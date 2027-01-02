import { describe, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { Browser, LaunchOptions } from "playwright-core";
import type { VisualEvidenceServer } from "@/components/feed/visual/evidence/driver";

import { translate } from "@/lib/i18n";
import { KIND_TOKENS } from "./fixtures/timelineScene";
import { browserCase, caseChromium as chromium, caseWebkit, openFixture, serveEvidenceFixture, ownedBrowserSocketEnvironment } from "@/components/kanban/issue1695BrowserHarness";

/*
 * The one rendered-evidence driver for the conversation window. Every case
 * here runs the production conversation components over rendered fixtures,
 * against the production stylesheet in Chromium, and is gated by its
 * environment variable, so a plain
 * `bun test` loads this file and skips every case:
 *
 *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=google-chrome-stable \
 *     bun test src/components/conversation/conversationWindow.browser.test.tsx
 *
 * The native send-paint case uses LLV_NATIVE_SEND_PAINT_TEST and installed
 * engines; its complete command is in docs/perf/send-click-to-paint.md.
 *
 * Add a conversation-window issue's rendered evidence as a `describe` block
 * here rather than as a new file (#1761).
 */

/* A case's timeout fails that case alone (see `browserCase` in the harness). */
const browserTest = browserCase(process.env.LLV_CONVERSATION_BROWSER_TEST === "1");
const LAUNCH: LaunchOptions = {
  headless: true,
  args: ["--no-sandbox"],
  ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
};
const FIXTURE = "src/components/conversation/conversationWindowEvidence.fixture.tsx";

/** What is wrong with a person's messages on the page: the name stands over the
    first word on the text's edge with the avatar before it, Copy at the top
    right, and the time or the state ends words of one line or stands under
    words of several, all of it read from the drawn lines. A message with no
    name keeps its time after its last word. With `whole`, a message out of
    view is a fault too; with `seen`, one above it is left alone. */
const senderFaults = (page: import("playwright-core").Page, whole = false, seen = false) => page.evaluate(([whole, seen]) => {
  const faults: string[] = [];
  const messages = [...document.querySelectorAll<HTMLElement>(".tl-own-root")].filter((message) => !seen || message.getBoundingClientRect().top > 0);
  const linesOf = (text: Node) => {
    const range = document.createRange();
    range.selectNodeContents(text);
    return [...range.getClientRects()].filter((line) => line.width > 1);
  };
  const view = document.querySelector("[data-log-feed-scroller]")?.getBoundingClientRect();
  for (const message of messages) {
    const body = message.querySelector<HTMLElement>(".tl-own-body")!, block = message.querySelector(".tl-own")!.getBoundingClientRect();
    const sender = body.querySelector<HTMLElement>("[data-message-sender]"), copy = message.querySelector(".tl-own-side [data-copy]")?.getBoundingClientRect();
    const said = (sender?.nextElementSibling ?? body.firstElementChild)?.textContent?.slice(0, 24);
    const fault = (what: string) => faults.push(`"${said}": ${what}`);
    if (whole && view && (block.top < view.top - 0.5 || block.bottom > view.bottom + 0.5)) fault(`out of view: ${block.top}–${block.bottom} of ${view.top}–${view.bottom}`);
    const end = body.querySelector(".tl-own-time, .tl-own-status [data-delivery-line]");
    if (!end?.textContent?.match(/\d\d:\d\d/)) { fault("no time"); continue; }
    const words: DOMRect[] = [];
    for (const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT); texts.nextNode();) {
      const text = texts.currentNode;
      /* An attachment's caption comes after the time and is not its words. */
      if (text.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_PRECEDING) break;
      if (text.textContent!.trim() && !text.parentElement!.closest("[data-message-sender], .tl-own-time, .tl-own-status, .sr-only, button")) words.push(...linesOf(text));
    }
    const box = body.getBoundingClientRect(), edge = box.left, time = end.getBoundingClientRect(), last = words.at(-1);
    const status = (end.closest(".tl-own-status") ?? end).getBoundingClientRect();
    if (last) {
      const drawn = words.reduce((count, line, at) => count + (at === 0 || line.top >= words[at - 1]!.bottom - 2 ? 1 : 0), 0);
      const beside = time.top < last.bottom - 2 && time.left >= last.right + 4 && time.left <= last.right + 28;
      /* A message cut at its beginning has the way to the rest of it in between. */
      const foot = Math.max(last.bottom, body.querySelector("[data-closes-above]")?.getBoundingClientRect().bottom ?? 0);
      const under = time.top >= foot - 2 && time.top <= foot + 24 && Math.abs(status.left - edge) <= 1;
      // A failed row wraps the timestamp and inline retry together.
      const room = last.right + 10 + status.width <= box.right;
      if (!(sender && drawn > 1 ? under : beside || (!room && time.top >= last.bottom - 2)))
        fault(`${drawn} lines end at ${last.right}, ${last.bottom} and the time stands at ${time.left}, ${time.top}`);
    }
    if (!copy?.width || block.right - copy.right > 5 || copy.top - block.top > 5 || copy.top < block.top) fault("Copy is not at the top right");
    if (!sender) { if (!message.closest("[data-row-key]")) fault("no name"); continue; }
    const avatar = sender.querySelector("[data-member-avatar]")!.getBoundingClientRect(), label = sender.querySelector<HTMLElement>("[data-member-avatar] + span")!;
    const name = linesOf(label.firstChild!), first = name[0]!, foot = name.at(-1)!;
    if (Math.abs(first.left - edge) > 0.5 || (words[0] && Math.abs(words[0].left - first.left) > 2)) fault(`the name starts at ${first.left}, the text at ${words[0]?.left ?? edge}`);
    if (avatar.right > first.left + 0.5 || avatar.left < block.left - 0.5 || Math.abs((avatar.top + avatar.bottom - first.top - first.bottom) / 2) > 1) fault(`the avatar stands at ${avatar.left}–${avatar.right}, ${avatar.top}, the name at ${first.left}, ${first.top}`);
    const side = message.querySelector(".tl-own-side")!.getBoundingClientRect();
    if (label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight + 1 || name.some((line) => line.right > side.left + 0.5) || getComputedStyle(label).textOverflow === "ellipsis") fault("the name is cut or runs under Copy");
    if (words[0] && (foot.bottom > words[0].top + 1 || words[0].top - foot.bottom > 14)) fault(`the name ends at ${foot.bottom}, the text starts at ${words[0].top}`);
  }
  return { faults, messages: messages.length, unnamed: messages.filter((message) => !message.querySelector("[data-message-sender]")).length };
}, [whole, seen] as const);

/** The engines a case is drawn in: `LLV_WEBKIT_BIN` adds WebKit. */
const ENGINES = ["chromium", ...(process.env.LLV_WEBKIT_BIN ? ["webkit"] : [])] as const;
const launchEngine = (name: string, options: LaunchOptions = LAUNCH) => name === "webkit"
  ? caseWebkit.launch({ headless: true, executablePath: process.env.LLV_WEBKIT_BIN, ...(options.env ? { env: options.env } : {}) }) : chromium.launch(options);
/** Pages side by side, as many as the engine's processes allow. */
const sideBySide = async <T,>(engineName: string, pages: readonly T[], draw: (page: T) => Promise<void>) => {
  const next = pages.values();
  await Promise.all(Array.from({ length: engineName === "webkit" ? 2 : 6 }, async () => { for (const page of next) await draw(page); }));
};

function fixtureRasterPng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const width = 64, height = 24;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = y * (width * 3 + 1) + 1 + x * 3;
    const bar = (x % 16) < 10 && y > 23 - Math.floor(x / 8) * 3;
    rows[offset] = bar ? 38 : 219; rows[offset + 1] = bar ? 108 : 232; rows[offset + 2] = bar ? 164 : 242;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("Claude native admission receipts", () => {
  const nativeBrowserTest = browserCase(process.env.LLV_CONVERSATION_BROWSER_TEST === "1"
    && process.env.LLV_NATIVE_RECEIPT_EVIDENCE !== undefined);
  nativeBrowserTest("original native, contained and ambiguous receipts reach the composer's existing states", async () => {
    const { captureNativeReceiptFrames } = await import("@/components/kanban/issue1695BrowserHarness");
    const sockets = ownedBrowserSocketEnvironment();
    const browser = await chromium.launch({ ...LAUNCH, env: sockets.env });
    try {
      expect(await captureNativeReceiptFrames(browser, path.join(process.env.LLV_EVIDENCE_DIR!, "native-admission", "rendered"),
        process.env.LLV_NATIVE_RECEIPT_EVIDENCE!, [1280])).toBe(32);
    } finally { await browser.close(); sockets.close(); }
  }, 240_000);
});

describe("retired orchestrator", () => {
  browserTest("a failed detailed seat read preserves the phone's retired-recipient block", async () => {
    const out = path.resolve(".artifacts/retired-orchestrator");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=retired-orchestrator&lang=uk&detailFailure=1`, { width: 390, height: 844 }, "dark", "uk");
      try {
        await page.locator("textarea").waitFor();
        await page.evaluate(() => (window as unknown as { retiredOrchestrator: { rotate(): void } }).retiredOrchestrator.rotate());
        const banner = page.locator("[data-retired-orchestrator]");
        await banner.waitFor();
        expect(await banner.getByRole("link").count()).toBe(0);
        expect(await banner.innerText()).toContain(translate("uk", "retiredOrchestrator.unavailable"));
        expect(await page.locator("[data-outbox-retry=retired-message]").isDisabled()).toBe(true);
        // No successor: nothing on the screen tells the operator to open one.
        expect(await page.locator("body").innerText()).not.toContain(translate("uk", "retiredOrchestrator.open"));
        expect(await page.locator('[data-testid="composer-send-blocked"]').innerText()).toContain(translate("uk", "retiredOrchestrator.sendBlocked"));
        expect(await page.locator("textarea").inputValue()).toBe("Unsent draft stays here");
        expect(await page.evaluate(() => (window as unknown as { retiredOrchestrator: { sends(): number } }).retiredOrchestrator.sends())).toBe(0);
        await page.screenshot({ path: path.join(out, "uk-dark-390-unavailable.png"), fullPage: true });
        expect(pageErrors).toEqual([]);
      } finally { await context.close(); }
    } finally { await browser.close(); served.stop(); }
  });
  browserTest("a rotated recipient keeps drafts and offers a current conversation link in every viewport", async () => {
    const out = path.resolve(".artifacts/retired-orchestrator");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of [390, 1280]) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=retired-orchestrator&lang=${lang}`, { width, height: 844 }, theme, lang);
        try {
          const draft = page.locator("textarea").first();
          await draft.waitFor();
          await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "Unsent draft stays here");
          await page.evaluate(() => (window as unknown as { retiredOrchestrator: { rotate(): void } }).retiredOrchestrator.rotate());
          const banner = page.locator("[data-retired-orchestrator]");
          await banner.waitFor();
          expect(await banner.innerText()).toContain(translate(lang, "retiredOrchestrator.title"));
          expect(await draft.inputValue()).toBe("Unsent draft stays here");
          expect(await page.locator('[data-testid="composer-send-blocked"] button').count()).toBe(0);
          expect(await page.locator("[data-outbox-retry=retired-message]").isDisabled()).toBe(true);
          // The call to action is the banner's link alone; the composer states the closed send without repeating it.
          expect(await page.getByText(translate(lang, "retiredOrchestrator.open")).count()).toBe(1);
          expect(await page.locator('[data-testid="composer-send-blocked"]').innerText()).toContain(translate(lang, "retiredOrchestrator.sendBlocked"));
          expect(await page.evaluate(() => (window as unknown as { retiredOrchestrator: { sends(): number } }).retiredOrchestrator.sends())).toBe(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}.png`), fullPage: true });
          await banner.getByRole("link").click();
          expect(new URL(page.url()).hash).toBe("#c=conversation_current");
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); served.stop(); }
  });
});

describe("scoped memory cap", () => {
  browserTest("the effective cap and clamp note fit every locale, theme and viewport", async () => {
    const out = path.resolve(".artifacts/memory-caps");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"] });
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
        for (const width of [390, 1280]) for (const mode of ["clamped", "unenforced"]) for (const surface of ["stages", "placeholder", "screen"]) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=memory-cap&lang=${lang}&mode=${mode}&surface=${surface}`, { width, height: 844 }, theme, lang);
          try {
            const frame = page.locator(`[data-memory-surface="${surface}"]`);
            const note = frame.locator("[data-agent-memory-cap]");
            await note.waitFor();
            await note.scrollIntoViewIfNeeded();
            expect(await note.innerText()).toBe(mode === "unenforced" ? translate(lang, "agentMemory.unenforced")
              : `${translate(lang, "agentMemory.cap", { size: 8 })} ${translate(lang, "agentMemory.clamped", { size: 12 })}`);
            const bounds = await note.evaluate(element => {
              const frame = element.closest("[data-memory-surface]")!.getBoundingClientRect();
              const box = element.getBoundingClientRect();
              const clipped: string[] = [];
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) {
                if (!walker.currentNode.textContent?.trim()) continue;
                const range = document.createRange();
                range.selectNodeContents(walker.currentNode);
                for (const rect of range.getClientRects()) {
                  if (rect.left < box.left || rect.right > box.right || rect.top < box.top || rect.bottom > box.bottom
                    || rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight) {
                    clipped.push(walker.currentNode.textContent);
                  }
                }
              }
              return { overflow: element.scrollWidth > element.clientWidth, inside: box.top >= frame.top && box.bottom <= frame.bottom, clipped };
            });
            expect(bounds.overflow).toBe(false);
            expect(bounds.inside).toBe(true);
            expect(bounds.clipped).toEqual([]);
            expect(pageErrors).toEqual([]);
            await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-${mode}-${surface}.png`), fullPage: true });
          } finally { await context.close(); }
        }
      }
    } finally { await browser?.close(); served.stop(); }
  }, 180_000);
});

describe("#1793 launch-prompt bubble", () => {
  /*
   * Rendered evidence for issue #1793: a launch whose receipt says its initial
   * message was delivered never renders a "Delivering" chip, and once the
   * transcript the launch created carries the launch's own first user record
   * the bubble is gone — never a second copy of that record beside it.
   *
   * Three cases, each at a phone and a desktop viewport, in both languages:
   *
   *   queued                 the honest spinner, before the receipt settles;
   *   receipt-delivered      the receipt settled it — no spinner, no lie;
   *   retired-on-transcript  the transcript answered, the bubble is gone and
   *                          the transcript's record is the message's only
   *                          rendering.
   *
   * Geometry goes to `evidence/issue-1793/bubble.json`; frames to
   * `.artifacts/issue-1793/`, which is not committed.
   */

  const OUT = path.resolve(".artifacts/issue-1793");
  const EVIDENCE = path.resolve("evidence/issue-1793");
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844 },
    { name: "desktop-1280", width: 1280, height: 900 },
  ] as const;
  const CASES = ["queued", "receipt-delivered", "retired-on-transcript"] as const;
  const LANGS = ["en", "uk"] as const;

  interface BubbleGeometry {
    /** How many launch bubbles the window paints beside the transcript. */
    outboxEntries: number;
    /** The bubble's own delivery state, as the row publishes it. */
    outboxState: string | null;
    /** The delivery wait phase, when the chip is in one. */
    outboxWait: string | null;
    /** The words the operator actually reads under the bubble. */
    statusLabel: string | null;
    /** A spinner under a bubble is the claim the message is still in flight. */
    spinner: boolean;
    /** The transcript's own record of the launch message is always present. */
    transcriptRecords: number;
    /** The window never pushes the page sideways. */
    overflowX: number;
    viewportWidth: number;
  }

  browserTest("the chip reads the receipt, and the transcript retires the bubble", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const geometry: Record<string, BubbleGeometry> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const viewport of VIEWPORTS) {
        for (const id of CASES) {
          for (const lang of LANGS) {
            const url = `${served.base}?case=${id}&lang=${lang}`;
            const { context, page, pageErrors } = await openFixture(
              browser,
              url,
              { width: viewport.width, height: viewport.height },
              "dark",
              lang,
            );
            try {
              await page.waitForSelector(`[data-evidence-case="${id}"]`);
              const reading = await page.evaluate(() => {
                const entry = document.querySelector("[data-outbox-entry]");
                const status = document.querySelector("[data-outbox-status]");
                return {
                  outboxEntries: document.querySelectorAll("[data-outbox-entry]").length,
                  outboxState: entry?.getAttribute("data-outbox-state") ?? null,
                  outboxWait: entry?.getAttribute("data-outbox-wait") ?? null,
                  statusLabel: status?.textContent?.trim() ?? null,
                  spinner: Boolean(document.querySelector("[data-outbox-entry] .animate-spin")),
                  transcriptRecords: document.querySelectorAll("[data-evidence-transcript]").length,
                  overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                  viewportWidth: window.innerWidth,
                };
              });
              expect(pageErrors).toEqual([]);
              geometry[`${id}-${viewport.name}-${lang}`] = reading;
              await page.screenshot({ path: path.join(OUT, `${id}-${viewport.name}-${lang}.png`), fullPage: true });

              /* The transcript's own record is always there, and the window
                 never scrolls sideways at either width. */
              expect(reading.transcriptRecords).toBe(1);
              expect(reading.overflowX).toBe(0);
              if (id === "queued") {
                /* Before the receipt settles, the spinner is the truth. */
                expect(reading.outboxEntries).toBe(1);
                expect(reading.outboxState).toBe("delivering");
                expect(reading.spinner).toBe(true);
              } else if (id === "receipt-delivered") {
                /* The receipt settled it: one bubble, no spinner, no wait. */
                expect(reading.outboxEntries).toBe(1);
                expect(reading.outboxState).toBe("delivered");
                expect(reading.outboxWait).toBeNull();
                expect(reading.spinner).toBe(false);
              } else {
                /* The transcript carries the record: nothing beside it. */
                expect(reading.outboxEntries).toBe(0);
                expect(reading.statusLabel).toBeNull();
              }
            } finally {
              await context.close();
            }
          }
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, "bubble.json"), `${JSON.stringify(geometry, null, 2)}\n`);
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 180_000);
});

describe("#1846 recurrence: the first turn that died unauthorized", () => {
  /*
   * Rendered evidence for the auth-terminal presentation fix. The engine wrote
   * one turn-end record and no answer, so what this frame shows IS the whole
   * of what the operator gets: either a failed terminal that names the
   * failure, quotes the provider and says what to do, or — the control case —
   * the quiet completion note a turn that really completed still gets.
   *
   * Both cases at a phone and a desktop viewport, in both languages. Geometry
   * goes to `evidence/issue-1846-auth-terminal/terminal.json`; frames to
   * `.artifacts/issue-1846-auth-terminal/`, which is not committed.
   */

  const OUT = path.resolve(".artifacts/issue-1846-auth-terminal");
  const EVIDENCE = path.resolve("evidence/issue-1846-auth-terminal");
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844 },
    { name: "desktop-1280", width: 1280, height: 900 },
  ] as const;
  const CASES = ["auth-terminal", "clean-terminal"] as const;
  /* The fixture's failing record quotes this in a JSON body; assembled from
     parts so no credential-shaped literal is committed. */
  const SENTINEL = ["sk", "live", "9f4c2ab77d31e05c86f0"].join("_");
  const LANGS = ["en", "uk"] as const;

  interface TerminalGeometry {
    /** The failed terminal's own reason, as the row publishes it. */
    turnError: string | null;
    /** The words the operator reads on the row. */
    rowText: string | null;
    /** A completion note beside a failure would be the old lie returning. */
    completionNotes: number;
    /** Its point on the line has the danger hue rather than muted grey. */
    danger: boolean;
    /** Nothing credential-shaped survived redaction onto the screen. */
    leaks: number;
    /** The row's painted box, so a frame proves it is actually visible. */
    box: { width: number; height: number } | null;
    overflowX: number;
    viewportWidth: number;
  }

  browserTest("the failed terminal is readable at both widths, and a real completion stays quiet", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const geometry: Record<string, TerminalGeometry> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const viewport of VIEWPORTS) {
        for (const id of CASES) {
          for (const lang of LANGS) {
            const url = `${served.base}?case=${id}&lang=${lang}`;
            const { context, page, pageErrors } = await openFixture(
              browser,
              url,
              { width: viewport.width, height: viewport.height },
              "dark",
              lang,
            );
            try {
              await page.waitForSelector(`[data-evidence-case="${id}"]`);
              const reading = await page.evaluate(() => {
                const row = document.querySelector("[data-turn-error]");
                const rect = row?.getBoundingClientRect();
                const dot = row?.querySelector(".tl-dot");
                const probe = document.body.appendChild(Object.assign(document.createElement("i"), { className: "text-danger" }));
                const danger = getComputedStyle(probe).color;
                probe.remove();
                const body = document.body.textContent ?? "";
                return {
                  turnError: row?.getAttribute("data-turn-error") ?? null,
                  rowText: row?.textContent?.trim() ?? null,
                  completionNotes: [...document.querySelectorAll("div")]
                    .filter((node) => node.children.length === 0 && /Task completed|Задачу завершено/.test(node.textContent ?? ""))
                    .length,
                  danger: dot ? getComputedStyle(dot).backgroundColor === danger : false,
                  leaks: (body.match(/[A-Za-z0-9]{24,}/g) ?? []).length,
                  box: rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null,
                  overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                  viewportWidth: window.innerWidth,
                };
              });
              expect(pageErrors).toEqual([]);
              geometry[`${id}-${viewport.name}-${lang}`] = reading;
              await page.screenshot({ path: path.join(OUT, `${id}-${viewport.name}-${lang}.png`), fullPage: true });

              /* Neither case pushes the page sideways, and no credential-shaped
                 run of characters is ever on screen. */
              expect(reading.overflowX).toBe(0);
              expect(reading.leaks).toBe(0);
              if (id === "auth-terminal") {
                /* The failure is on screen, painted, and says all three things:
                   what failed, what the provider said, what to do next. */
                expect(reading.turnError).toBe("auth");
                expect(reading.danger).toBe(true);
                expect(reading.box!.width).toBeGreaterThan(200);
                expect(reading.box!.height).toBeGreaterThan(40);
                expect(reading.completionNotes).toBe(0);
                expect(reading.rowText).toContain(lang === "uk" ? "в акаунт треба ввійти знову" : "the account needs a new sign-in");
                /* The Viewer's own explanation, and never the provider's
                   sentence, which the fixture's record carries verbatim. */
                expect(reading.rowText).toContain(lang === "uk" ? "вхід цього акаунта більше не дійсний" : "sign-in is no longer valid");
                expect(reading.rowText).toContain(lang === "uk" ? "Увійдіть" : "Sign in to it again");
                expect(reading.rowText).not.toContain("refresh token has expired");
                expect(reading.rowText).not.toContain(SENTINEL);
              } else {
                /* A turn that really completed says nothing of its own: its
                   answer's head carries how long it took. */
                expect(reading.turnError).toBeNull();
                expect(reading.completionNotes).toBe(0);
              }
            } finally {
              await context.close();
            }
          }
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, "terminal.json"), `${JSON.stringify(geometry, null, 2)}\n`);
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 180_000);
});

describe("composer stays usable with a dead host", () => {
  /*
   * Rendered evidence for sending with the agent's host gone.
   *
   * The claim is that the operator writes, attaches, and presses Send ONCE —
   * no restore button in front of it — and that the message then says what it
   * is doing. So the frames are: the composer itself on a reclaimed
   * conversation, with a real draft and a real staged image; and the one
   * message's row in each state the send passes through, including a resume
   * that failed.
   *
   * Since send-latency slice 3 what the row SAYS at rest is one sentence for
   * every unconfirmed state; the transport's own words are its evidence, read
   * here from the affordance that holds them. The frames still cover every
   * state, because the point of this block is that the send works with the
   * host gone, not that each step announces itself.
   *
   * The composer case reads its capability props from the production matrix,
   * so a frame cannot show an open picker the shipped matrix would have
   * closed. Every case runs at a phone and a desktop viewport, in both
   * languages — the phone matters twice over here, because its send slot used
   * to turn into «Respawn» the moment the host stopped.
   *
   * Geometry goes to `evidence/dead-host-composer/composer.json`; frames to
   * `.artifacts/dead-host-composer/`, which is not committed.
   */

  const OUT = path.resolve(".artifacts/dead-host-composer");
  const EVIDENCE = path.resolve("evidence/dead-host-composer");
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844 },
    { name: "desktop-1280", width: 1280, height: 900 },
  ] as const;
  const CASES = [
    "dead-host-composer",
    "dead-host-not-resumable",
    "dead-host-queued",
    "dead-host-resuming",
    "dead-host-delivering",
    "dead-host-delivered",
    "dead-host-resume-failed",
  ] as const;
  const LANGS = ["en", "uk"] as const;

  interface DeadHostGeometry {
    /** Whether the field the operator types into is present and writable. */
    fieldEnabled: boolean | null;
    /** The draft actually in it, so a frame proves the text was not dropped. */
    draftLength: number;
    /** Staged attachment tiles that finished decoding: the photo is really there. */
    readyTiles: number;
    /** The attach control, and whether it is open. */
    attachEnabled: boolean | null;
    /** Any reason painted on the attach control — the withheld-images tooltip. */
    attachReason: string | null;
    /** Send, and whether one press is available. */
    sendEnabled: boolean | null;
    /** Dictation, and whether it is available on the same surface. */
    micEnabled: boolean | null;
    /** The blocked-send strip. Present is the gate; absent is the fix. */
    sendBlockedStrip: boolean;
    /** The reason painted where Send is genuinely blocked, which only the
        permanently non-resumable case has. */
    sendBlockedText: string | null;
    /** The phone's one control under the field, by the kind it took. A
        stopped host used to make this «Respawn» with a message already
        written; it has to read as Send. */
    slotKind: string | null;
    slotLabel: string | null;
    /** Whether the blocked Send is really inert, found by the reason it wears
        as its accessible name. */
    blockedSendInert: boolean | null;
    /** The message's own delivery state and wait phase, as the row publishes them. */
    outboxState: string | null;
    outboxWait: string | null;
    /** The words under the bubble the operator actually reads. */
    statusLabel: string | null;
    /** The transport evidence the row's own affordance holds. */
    transportLabel: string | null;
    /** A retry beside a failed message. */
    retryActions: number;
    /** A spinner claims the message is moving. */
    spinner: boolean;
    overflowX: number;
    viewportWidth: number;
  }

  browserTest("one press sends, and the message says what it is doing", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const geometry: Record<string, DeadHostGeometry> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const viewport of VIEWPORTS) {
        for (const id of CASES) {
          for (const lang of LANGS) {
            const url = `${served.base}?case=${id}&lang=${lang}`;
            const { context, page, pageErrors } = await openFixture(
              browser,
              url,
              { width: viewport.width, height: viewport.height },
              "dark",
              lang,
            );
            try {
              await page.waitForSelector(`[data-evidence-case="${id}"]`);
              if (id === "dead-host-composer" || id === "dead-host-not-resumable") {
                /* The staged tile decodes asynchronously through the real
                   attachment intake; wait for it rather than racing it. */
                await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
              }
              const reading = await page.evaluate((labels: { attach: string; send: string; mic: string; retry: string; blocked: string }) => {
                const byLabel = (label: string) =>
                  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
                const field = document.querySelector<HTMLTextAreaElement>("textarea");
                const attach = byLabel(labels.attach);
                const send = byLabel(labels.send);
                const mic = byLabel(labels.mic);
                const entry = document.querySelector("[data-outbox-entry]");
                const status = document.querySelector("[data-outbox-status]");
                return {
                  fieldEnabled: field ? !field.disabled : null,
                  draftLength: field?.value.length ?? 0,
                  readyTiles: document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length,
                  attachEnabled: attach ? !attach.disabled : null,
                  attachReason: attach?.getAttribute("title") ?? null,
                  sendEnabled: send ? !send.disabled && send.getAttribute("aria-disabled") !== "true" : null,
                  micEnabled: mic ? !mic.disabled : null,
                  sendBlockedStrip: Boolean(document.querySelector('[data-testid="composer-send-blocked"]')),
                  sendBlockedText: document.querySelector('[data-testid="composer-send-blocked"]')?.textContent?.trim() ?? null,
                  blockedSendInert: (() => {
                    /* A blocked Send wears its REASON as its accessible name,
                       which is also why it is not found under the send label. */
                    const button = byLabel(labels.blocked);
                    return button ? button.disabled || button.getAttribute("aria-disabled") === "true" : null;
                  })(),
                  /* The phone's slot publishes its own kind on the control. */
                  slotKind: document.querySelector("[data-mobile2-send]")?.getAttribute("data-mobile2-send") ?? null,
                  slotLabel: document.querySelector("[data-mobile2-send]")?.getAttribute("aria-label") ?? null,
                  outboxState: entry?.getAttribute("data-outbox-state") ?? null,
                  outboxWait: entry?.getAttribute("data-outbox-wait") ?? null,
                  statusLabel: status?.textContent?.trim() ?? null,
                  transportLabel: document.querySelector("[data-outbox-progress]")?.getAttribute("title") ?? null,
                  retryActions: document.querySelectorAll(`button[data-outbox-retry]`).length,
                  spinner: Boolean(document.querySelector("[data-outbox-entry] .animate-spin")),
                  overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                  viewportWidth: window.innerWidth,
                };
              }, {
                attach: translate(lang, "composer.addAttachments"),
                send: translate(lang, "composer.sendToAgent"),
                mic: translate(lang, "mic.dictate"),
                retry: translate(lang, "outbox.retry"),
                blocked: translate(lang, "deadHost.rootRemoved"),
              });
              expect(pageErrors).toEqual([]);
              geometry[`${id}-${viewport.name}-${lang}`] = reading;
              await page.screenshot({ path: path.join(OUT, `${id}-${viewport.name}-${lang}.png`), fullPage: true });

              expect(reading.overflowX).toBe(0);
              if (id === "dead-host-composer") {
                /* Everything the operator needs to write the message is open,
                   at both widths, in both languages — and nothing tells them
                   to press something else first. */
                expect(reading.fieldEnabled).toBe(true);
                expect(reading.draftLength).toBeGreaterThan(0);
                expect(reading.readyTiles).toBe(1);
                expect(reading.attachEnabled).toBe(true);
                expect(reading.attachReason).toBeNull();
                expect(reading.sendEnabled).toBe(true);
                expect(reading.micEnabled).toBe(true);
                expect(reading.sendBlockedStrip).toBe(false);
                /* The phone's one control under the field is the SEND, with a
                   message already written — never the respawn that used to
                   stand in front of it. At 1280 there is no slot at all and
                   the bar's own Send is the control, which is why the kind is
                   only asserted where the slot renders. */
                if (viewport.width === 390) {
                  expect(reading.slotKind).toBe("send");
                  expect(reading.slotLabel).toBe(translate(lang, "composer.sendToAgent"));
                }
              } else if (id === "dead-host-not-resumable") {
                /* The one permanently non-resumable state. The field, the
                   attachment and the dictation stay exactly as usable — the
                   draft is not confiscated — while Send says why it cannot
                   help and names the action that can. */
                expect(reading.fieldEnabled).toBe(true);
                expect(reading.draftLength).toBeGreaterThan(0);
                expect(reading.readyTiles).toBe(1);
                /* Not found under the send label at all: it wears its reason. */
                expect(reading.sendEnabled).toBeNull();
                expect(reading.blockedSendInert).toBe(true);
                expect(reading.sendBlockedText).toBe(translate(lang, "deadHost.rootRemoved"));
                /* And it is not a retry invitation: no Retry is offered for a
                   state that can never change back. */
                expect(reading.retryActions).toBe(0);
              } else if (id === "dead-host-queued") {
                expect(reading.outboxState).toBe("queued");
                expect(reading.statusLabel).toBe(translate(lang, "outbox.awaitingConfirmation"));
                expect(reading.transportLabel).toBe(translate(lang, "outbox.queued"));
              } else if (id === "dead-host-resuming") {
                /* The one state the vocabulary did not have: the send's own
                   recovery, under way, reading and spinning like progress. */
                expect(reading.outboxWait).toBe("resuming-host");
                expect(reading.transportLabel).toBe(translate(lang, "runtime.receipt.resumingHostFor", {
                  waited: translate(lang, "runtime.receipt.waitedMin", { n: 1 }),
                }));
                expect(reading.spinner).toBe(true);
              } else if (id === "dead-host-delivering") {
                /* The host is back and the message is being handed to it: the
                   step between "starting" and "delivered", which the committed
                   case list used to skip over. */
                expect(reading.outboxState).toBe("delivering");
                expect(reading.transportLabel).toBe(translate(lang, "outbox.delivering"));
                /* The operator reads the same sentence they read a moment ago:
                   the hand-over is progress, not news. */
                expect(reading.statusLabel).toBe(translate(lang, "outbox.awaitingConfirmation"));
                expect(reading.retryActions).toBe(0);
              } else if (id === "dead-host-delivered") {
                expect(reading.outboxState).toBe("delivered");
                /* Arrival clears the affordance; the row is the message. */
                expect(reading.transportLabel).toBeNull();
                expect(reading.spinner).toBe(false);
              } else {
                /* A resume the server gave up on: the reason in the operator's
                   own language — never the runtime's English sentence, which
                   is what they photographed inside the Ukrainian interface —
                   and exactly one action. */
                expect(reading.outboxState).toBe("failed");
                expect(reading.statusLabel).toBe(translate(lang, "outbox.failure.hostBusy"));
                expect(reading.statusLabel).not.toContain("contended attempts");
                expect(reading.retryActions).toBe(1);
              }
            } finally {
              await context.close();
            }
          }
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, "composer.json"), `${JSON.stringify(geometry, null, 2)}\n`);
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 240_000);
});

/** The refusals a Telegram launch can leave on a message, by the fixture's
    `?cause=`, with the lines each one renders. */
const TELEGRAM_REFUSALS = ["off", "withdrawn", "conflict"] as const;
const TELEGRAM_REFUSAL_KEYS = {
  off: { outbox: "outbox.failure.telegramOff", cause: "receipt.cause.telegramOff", remedy: "receipt.remedy.telegramOff" },
  withdrawn: { outbox: "outbox.failure.telegramWithdrawn", cause: "receipt.cause.telegramWithdrawn", remedy: "receipt.remedy.telegramWithdrawn" },
  conflict: { outbox: "outbox.failure.telegramNameTaken", cause: "receipt.cause.telegramNameTaken", remedy: "receipt.remedy.telegramNameTaken" },
} as const;

describe("a restart refused for Telegram reads as one line with what to do", () => {
  /*
   * A conversation that holds the Telegram tool used to refuse every message
   * while Telegram was disconnected, and the operator read the runtime's
   * sentence about it twice inside a Ukrainian interface. The restart is no
   * longer refused for that; journals still carry the sentence, and a
   * withdrawn grant still refuses, so the row has to say it well.
   *
   *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=google-chrome-stable \
   *     bun test src/components/conversation/conversationWindow.browser.test.tsx -t "refused for Telegram"
   *
   * The failed row over `?case=dead-host-telegram-refused`, for the three
   * refusals (Telegram disconnected, the grant withdrawn, the account's own
   * entry in the way), at 390 and 1440 px in en and uk: the reason is one
   * sentence in the interface language with its action, it appears once, and
   * the disclosure behind it prints no raw sentence. Readings go to `evidence/telegram-refusal/outbox.json`; frames to
   * `.artifacts/telegram-refusal/`, which is not committed.
   */
  const OUT = path.resolve(".artifacts/telegram-refusal");
  const EVIDENCE = path.resolve("evidence/telegram-refusal");
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844 },
    { name: "desktop-1440", width: 1440, height: 900 },
  ] as const;

  browserTest("at 390 and 1440 px in en and uk, said once in the interface language", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const readings: Record<string, unknown> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const refusal of TELEGRAM_REFUSALS) for (const viewport of VIEWPORTS) {
        for (const lang of ["en", "uk"] as const) {
          const sentence = translate(lang, TELEGRAM_REFUSAL_KEYS[refusal].outbox);
          const { context, page, pageErrors } = await openFixture(
            browser,
            `${served.base}?case=dead-host-telegram-refused&cause=${refusal}&lang=${lang}`,
            { width: viewport.width, height: viewport.height },
            "dark",
            lang,
          );
          try {
            await page.waitForSelector('[data-evidence-case="dead-host-telegram-refused"]');
            await page.waitForSelector("[data-outbox-reason]");
            const read = () => page.evaluate((sentence: string) => {
              const failure = document.querySelector("[data-outbox-failure]");
              const reason = document.querySelector<HTMLElement>("[data-outbox-reason]");
              const box = reason?.getBoundingClientRect();
              const text = document.body.innerText;
              return {
                statusLabel: document.querySelector("[data-outbox-status]")?.textContent?.trim() ?? null,
                timesSaid: text.split(sentence).length - 1,
                runtimeWords: /MCP|connector|structured host|reclaimed/i.test(text),
                rawLines: document.querySelectorAll("[data-outbox-raw], [data-outbox-transport]").length,
                actions: [...(failure?.querySelectorAll("button") ?? [])].filter((button) => !button.hasAttribute("data-outbox-reason")).length,
                reasonInsideViewport: box ? box.left >= 0 && box.right <= window.innerWidth : false,
                reasonWidth: box ? Math.round(box.width) : 0,
                reasonHeight: box ? Math.round(box.height) : 0,
                overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                viewportWidth: window.innerWidth,
              };
            }, sentence);
            const closed = await read();
            await page.screenshot({ path: path.join(OUT, `${refusal}-${viewport.name}-${lang}.png`), fullPage: true });
            await page.locator("[data-outbox-reason]").first().click();
            await page.waitForSelector("[data-outbox-detail]");
            const open = await read();
            await page.screenshot({ path: path.join(OUT, `${refusal}-${viewport.name}-${lang}-open.png`), fullPage: true });
            readings[`${refusal}-${viewport.name}-${lang}`] = { closed, open };
            expect(pageErrors).toEqual([]);
            for (const reading of [closed, open]) {
              expect(reading.statusLabel).toBe(sentence);
              expect(reading.timesSaid).toBe(1);
              expect(reading.runtimeWords).toBe(false);
              expect(reading.rawLines).toBe(0);
              expect(reading.actions).toBe(1);
              expect(reading.reasonInsideViewport).toBe(true);
              expect(reading.overflowX).toBe(0);
            }
          } finally {
            await context.close();
          }
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, "outbox.json"), `${JSON.stringify(readings, null, 2)}\n`);
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 240_000);
});

describe("the composer's notice for a Telegram refusal fits a phone and says what to do", () => {
  /*
   * The composer's own notice for the same refusal is one clipping line, and
   * its chip is another. With the whole sentence in both, a 390 px phone cut
   * the line before the action, said "send again" twice, and kept the rest in
   * a hover title a phone never shows.
   *
   *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=google-chrome-stable \
   *     bun test src/components/conversation/conversationWindow.browser.test.tsx -t "composer's notice for a Telegram refusal"
   *
   * `?case=telegram-refused-composer` — one message that failed twice — for
   * the three refusals (Telegram disconnected, the grant withdrawn, the
   * account's own entry in the way), at 390 and
   * 1440 px in en and uk, at rest and expanded: the line and the chip carry the
   * short cause unclipped, the action is a wrapped sentence in the expanded
   * detail, and no line of the notice repeats another. Readings go to
   * `evidence/telegram-refusal/composer-notice.json`; frames to
   * `.artifacts/telegram-refusal/`, which is not committed.
   */
  const OUT = path.resolve(".artifacts/telegram-refusal");
  const EVIDENCE = path.resolve("evidence/telegram-refusal");
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844 },
    { name: "desktop-1440", width: 1440, height: 900 },
  ] as const;

  browserTest("at 390 and 1440 px in en and uk, unclipped, with the action in the expanded detail", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const readings: Record<string, unknown> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const refusal of TELEGRAM_REFUSALS) for (const viewport of VIEWPORTS) {
        for (const lang of ["en", "uk"] as const) {
          const { context, page, pageErrors } = await openFixture(
            browser,
            `${served.base}?case=telegram-refused-composer&cause=${refusal}&lang=${lang}`,
            { width: viewport.width, height: viewport.height },
            "dark",
            lang,
          );
          try {
            await page.waitForSelector('[data-evidence-case="telegram-refused-composer"]');
            await page.waitForSelector("[data-delivery-notice-cause]");
            const read = () => page.evaluate(() => {
              const clipped = (element: HTMLElement | null) => element ? Math.max(0, element.scrollWidth - element.clientWidth) : null;
              const inside = (element: Element | null) => {
                const box = element?.getBoundingClientRect();
                return box ? box.width > 0 && box.left >= 0 && box.right <= window.innerWidth : false;
              };
              const line = document.querySelector<HTMLElement>("[data-delivery-notice-cause]");
              const detail = document.querySelector<HTMLElement>("[data-delivery-notice-sentence]");
              const open = document.querySelector<HTMLDetailsElement>("[data-delivery-notice]")?.open ?? false;
              const chip = document.querySelector<HTMLElement>("[data-receipt-status] .truncate");
              return {
                line: line?.textContent ?? null,
                lineClippedPx: clipped(line),
                lineWidth: line ? Math.round(line.getBoundingClientRect().width) : 0,
                attempts: document.querySelector("[data-delivery-notice-count] [aria-hidden]")?.textContent ?? null,
                detail: open ? detail?.textContent ?? null : null,
                detailInsideViewport: open ? inside(detail) : false,
                detailLines: open && detail ? Math.round(detail.getBoundingClientRect().height / parseFloat(getComputedStyle(detail).lineHeight)) : 0,
                chip: open ? chip?.textContent ?? null : null,
                chipClippedPx: open ? clipped(chip) : null,
                chipInsideViewport: open ? inside(chip) : false,
                runtimeWords: /MCP|connector|structured host|reclaimed/i.test(document.body.innerText),
                overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                viewportWidth: window.innerWidth,
              };
            });
            const closed = await read();
            await page.screenshot({ path: path.join(OUT, `composer-${refusal}-${viewport.name}-${lang}.png`), fullPage: true });
            await page.locator("[data-delivery-notice] > summary").click({ position: { x: 8, y: 20 } });
            await page.waitForSelector("[data-delivery-notice-sentence]", { state: "visible" });
            const open = await read();
            await page.screenshot({ path: path.join(OUT, `composer-${refusal}-${viewport.name}-${lang}-open.png`), fullPage: true });
            readings[`${refusal}-${viewport.name}-${lang}`] = { closed, open };
            expect(pageErrors).toEqual([]);
            const cause = translate(lang, TELEGRAM_REFUSAL_KEYS[refusal].cause);
            const remedy = translate(lang, TELEGRAM_REFUSAL_KEYS[refusal].remedy);
            for (const reading of [closed, open]) {
              /* One line for two failed attempts, with the short cause whole. */
              expect(reading.line).toBe(`${translate(lang, "composer.deliveryFailed")} — ${cause}`);
              expect(reading.lineClippedPx).toBe(0);
              expect(reading.attempts).toBe("×2");
              expect(reading.runtimeWords).toBe(false);
              expect(reading.overflowX).toBe(0);
            }
            /* What to do is read without hover: a wrapped sentence on the page. */
            expect(open.detail).toBe(remedy);
            expect(open.detailInsideViewport).toBe(true);
            expect(open.chip).toBe(translate(lang, "receipt.human.verbatim", { reason: cause }));
            expect(open.chipClippedPx).toBe(0);
            expect(open.chipInsideViewport).toBe(true);
            /* No line of the notice is a copy of another. */
            expect(new Set([open.line, open.detail, open.chip]).size).toBe(3);
            expect(open.line).not.toContain(remedy);
            expect(open.chip).not.toContain(remedy);
          } finally {
            await context.close();
          }
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, "composer-notice.json"), `${JSON.stringify(readings, null, 2)}\n`);
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 240_000);
});

describe("send latency slice 3: one message, one row", () => {
  /*
   * Rendered evidence for the operator's complaint that a sent message passes
   * through a pile of visually different states before it settles.
   *
   * ONE page, one mounted conversation window — the production `LogFeed` and
   * `ConversationComposer` over the production outbox store — and a configurable fake
   * host behind them. The driver types into the real field, submits through
   * the path it is exercising, and then advances the host: a receipt lands,
   * the axes move, the transcript carries the message. Every frame it
   * photographs is a frame that ONE submission really reached, which is the
   * only way a transition can be observed at all. Pre-arranged snapshots of
   * each state, in a fresh context each, is what the previous round did, and
   * it is why a replaced node looked identical to an adopted one.
   *
   * What is written down, per frame: the bubble's painted width, opacity, type
   * size, padding and FULL position (both axes), the words beside the message,
   * the controls on it, and whether the row is still the very same DOM node —
   * marked on the first frame and looked for by that mark afterwards.
   *
   * The number the work is judged by is `distinctRenderings`: how many
   * different descriptions one ordinary message passes through between Send
   * and the transcript's own record of it. `evidence/message-row/
   * before-default-branch.json` is this same driver, unchanged, run against
   * the default branch over the ordinary send alone — which is how the before
   * and the after are the same measurement rather than two descriptions of
   * one. (Only the success scenario runs there: the affordance the other
   * scenarios disclose does not exist on that side.)
   *
   * Every scenario runs at a phone (with touch emulated, as a phone has) and a
   * desktop viewport, in both themes and both languages. Geometry goes to
   * `evidence/message-row/one-row.json`; frames to `.artifacts/message-row/`
   * and, so the operator can look at the pixels before merging, to
   * `/var/tmp/llv-message-row-evidence/`. Neither raster directory is
   * committed.
   */

  const OUT = path.resolve(".artifacts/message-row");
  const EVIDENCE = path.resolve("evidence/message-row");
  const LOOK = "/var/tmp/llv-message-row-evidence";
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844, touch: true },
    { name: "desktop-1280", width: 1280, height: 900, touch: false },
  ] as const;
  const LANGS = ["en", "uk"] as const;
  const THEMES = ["dark", "light"] as const;

  const MESSAGE = "Check what is blocking the release and tell me which lane owns it.";
  const FAILURE_RAW = "structured host recovery failed after 12 contended attempts: account is busy";

  /** One submission's whole life, as steps the driver performs on the page. */
  type Step =
    | { state: string; act: "submit-button" | "submit-keyboard" }
    | { state: string; act: "attach-and-select" }
    /* A non-image attachment, and a send that is nothing BUT an attachment —
       the two shapes whose caption reads differently and whose row the
       adoption used to shrink (round-4 P2). */
    | { state: string; act: "attach-document" }
    | { state: string; act: "attach-image-only" }
    | { state: string; act: "settle"; status: "delivered" | "queued" | "uncertain" }
    | { state: string; act: "axes"; host: string; turn: string }
    | { state: string; act: "echo" }
    /* The provenance read the scenario held open finally answers. */
    | { state: string; act: "release-provenance" }
    | { state: string; act: "disclose"; target: "progress" | "reason" };

  /* `holdProvenance` holds `/api/log/provenance` open from before the
     submission to the step that releases it — the independent review's own
     probe (#1950 round 2, second round), which put two copies of a document
     and of a lost acknowledgement on screen and pushed an image-only row down
     by its own picture for as long as the response took. */
  const SCENARIOS: { id: string; holdProvenance?: true; steps: Step[] }[] = [
    /* An ordinary send that simply works, all the way to the transcript's own
       record being adopted into the row the operator already had. */
    { id: "success", steps: [
      { state: "submitted", act: "submit-button" },
      { state: "accepted", act: "settle", status: "queued" },
      { state: "confirmed", act: "settle", status: "delivered" },
      { state: "transcript", act: "echo" },
    ] },
    /* Admitted and parked: the agent is inside a turn, and a structured send
       only crosses at a turn boundary — and then the turn ends and the message
       goes all the way through. A scenario that stops at the park cannot say
       whether the row survived the arrival, which is the whole claim. */
    { id: "queued-behind-turn", steps: [
      { state: "submitted", act: "submit-keyboard" },
      { state: "queued-behind-turn", act: "axes", host: "hosted", turn: "running" },
      { state: "turn-ended", act: "axes", host: "hosted", turn: "idle" },
      { state: "confirmed", act: "settle", status: "delivered" },
      { state: "transcript", act: "echo" },
    ] },
    /* Admitted while nothing is hosting the conversation: the send raises the
       host on its way to delivering, and the host comes back. */
    { id: "held-for-host", steps: [
      { state: "submitted", act: "submit-button" },
      { state: "held-for-host", act: "axes", host: "recovering", turn: "unknown" },
      { state: "host-back", act: "axes", host: "hosted", turn: "idle" },
      { state: "confirmed", act: "settle", status: "delivered" },
      { state: "transcript", act: "echo" },
    ] },
    /* The acknowledgement never came back. The message may well be in the
       journal, so the row may never say it was not sent — and when the
       transcript then carries the message, that record is the answer nobody
       could get on the wire. It belongs to the row the operator already has:
       binding it beside that row is what put the message on screen TWICE
       (round-4 P1), which is why this scenario now runs through arrival. */
    { id: "lost-acknowledgement", steps: [
      { state: "lost-acknowledgement", act: "submit-button" },
      { state: "lost-acknowledgement-open", act: "disclose", target: "progress" },
      { state: "transcript", act: "echo" },
    ] },
    /* A failure the server proved: one reason in the operator's language, one
       thing to do about it, and the runtime's English sentence one tap away. */
    { id: "safe-failure", steps: [
      { state: "failed", act: "submit-keyboard" },
      { state: "failed-open", act: "disclose", target: "reason" },
    ] },
    /* The submission that carries more than words: a staged image and a
       reference to the card the operator was looking at. Both belong to the
       row from the first frame, and both must survive the transcript's own
       record arriving — the badge is how the operator checks what they asked
       ABOUT, and losing it on arrival is the same defect as losing the node. */
    { id: "attachment-and-context", steps: [
      { state: "prepared", act: "attach-and-select" },
      { state: "submitted-with-attachment", act: "submit-button" },
      { state: "attachment-confirmed", act: "settle", status: "delivered" },
      { state: "attachment-transcript", act: "echo" },
    ] },
    /* The same walk for a DOCUMENT, whose caption is a different sentence and
       whose bytes the transcript does not carry as a picture. */
    { id: "document-attachment", steps: [
      { state: "prepared", act: "attach-document" },
      { state: "submitted-with-document", act: "submit-button" },
      { state: "document-confirmed", act: "settle", status: "delivered" },
      { state: "document-transcript", act: "echo" },
    ] },
    /* And a send that is nothing but a picture — through its own arrival,
       which is where it used to break. It has no text for a record to be
       recognised by, so the feed dropped the record and painted the engine's
       copy of the picture as a row ABOVE the message, moving the operator's
       own row down the conversation (round-2 P2). The record names the
       submission it was written for, so it lands IN that row. */
    { id: "image-only", steps: [
      { state: "prepared", act: "attach-image-only" },
      { state: "submitted-image-only", act: "submit-button" },
      { state: "image-only-confirmed", act: "settle", status: "delivered" },
      { state: "image-only-transcript", act: "echo" },
    ] },
    /* The same three arrivals with the join held open the whole way. The
       document and the picture were admitted, so this browser already holds
       the operation id their records name and binds them itself. The lost
       acknowledgement was never named to it: its record waits for the join
       instead of painting a second copy, and lands in the row when it comes. */
    { id: "document-held-join", holdProvenance: true, steps: [
      { state: "prepared", act: "attach-document" },
      { state: "held-submitted-with-document", act: "submit-button" },
      { state: "held-document-confirmed", act: "settle", status: "delivered" },
      { state: "held-document-transcript", act: "echo" },
      { state: "held-document-released", act: "release-provenance" },
    ] },
    { id: "image-only-held-join", holdProvenance: true, steps: [
      { state: "prepared", act: "attach-image-only" },
      { state: "held-submitted-image-only", act: "submit-button" },
      { state: "held-image-only-confirmed", act: "settle", status: "delivered" },
      { state: "held-image-only-transcript", act: "echo" },
      { state: "held-image-only-released", act: "release-provenance" },
    ] },
    { id: "lost-ack-held-join", holdProvenance: true, steps: [
      { state: "held-lost-acknowledgement", act: "submit-button" },
      { state: "held-lost-ack-transcript", act: "echo" },
      { state: "held-lost-ack-released", act: "release-provenance" },
    ] },
    /* A Claude conversation, with a picture and a card reference riding the
       send. Its record parses as a system row that the renderer resolves back
       into the operator's bubble, and left beside the submission's row that
       was a second confirmed bubble at both widths, settled or not. */
    { id: "claude-canonical", steps: [
      { state: "prepared", act: "attach-and-select" },
      { state: "claude-submitted", act: "submit-button" },
      { state: "claude-confirmed", act: "settle", status: "delivered" },
      { state: "claude-transcript", act: "echo" },
    ] },
  ];

  /** A 48x48 PNG, two-tone: a real image through the production intake. */
  const TILE_PNG = "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAX0lEQVR42u3XsQkAIAwEQCcRR3AVW6d3E90g"
    + "FhYKXpHyIVc9n3obM7pcani38wkAAAAA4Ajw+oO7PAAAAADAGUATAwAAANgDmhgAAADAHtDEAAAAAPaAJgYAAAD4DrAAlLbY"
    + "gOGW5kkAAAAASUVORK5CYII=";

  interface RowReading {
    state: string;
    /** Copies of the operator's message on screen. One, always. */
    bubbles: number;
    /** Everything about the bubble a person could see change, both axes. */
    bubble: {
      width: number;
      height: number;
      opacity: string;
      fontSize: string;
      padding: string;
      radius: string;
      /** Distance from the window's right edge, and the bubble's own place in
          the CONVERSATION: its offset inside the feed's scrolled content, which
          is a coordinate the row can actually move within. Measuring it against
          the row's own box (below) is how a move stayed invisible for two
          rounds — a bubble is always at the top of its own row. */
      right: number;
      top: number;
    } | null;
    /** The old, blind reading: the bubble's top inside its own row, which is
        zero whatever happens to the row. Kept so the negative control can show
        that it does not move when the stable coordinate does. */
    topWithinRow: number | null;
    /** Whether the row is still the node the first frame marked. */
    sameNode: boolean;
    /** Whether the bubble inside it is still that node's own body. */
    sameBody: boolean;
    /** Words on the row that are not the message itself. */
    aside: string;
    badge: string;
    inBubble: string;
    /** Controls on the message, by their accessible name. */
    controls: string[];
    /** The conversation's OWN attachment cards — the agent's copy of what the
        submission carried, rendered as its own row below the message. The
        caption inside the bubble is about the submission; this is the picture
        itself, and the two must never be the same thing twice. */
    transcriptAttachments: number;
    /** The row's own phase, where the row publishes one. */
    phase: string | null;
    outboxState: string | null;
    queue: unknown[];
    overflowX: number;
    viewportWidth: number;
  }

  /** Read in the page. The bubble is the block the message is drawn in. */
  const READ = (state: string) => {
    const row = document.querySelector("[data-message-row]")
      ?? document.querySelector("[data-outbox-entry]")
      ?? document.querySelector('[data-feed-kind="user"]');
    const bubbles = [...document.querySelectorAll("[data-user-bubble]")];
    const bubble = bubbles[bubbles.length - 1];
    const painted = bubble ? getComputedStyle(bubble) : null;
    const rect = bubble?.getBoundingClientRect();
    const rowRect = (row as HTMLElement | null)?.getBoundingClientRect();
    /* The conversation's own scrolled content is the stable frame of reference:
       a row that moves within the feed moves in this coordinate, and scrolling
       does not. Without a scroller (a fixture that renders one arranged frame)
       the document itself is that frame. */
    const scroller = document.querySelector("[data-log-feed-scroller]") as HTMLElement | null;
    const scrollerRect = scroller?.getBoundingClientRect();
    const feedTop = (rect?: DOMRect) => rect
      ? Math.round(rect.top - (scrollerRect?.top ?? 0) + (scroller?.scrollTop ?? window.scrollY))
      : 0;
    const rowText = row?.textContent ?? "";
    const bubbleText = bubble?.textContent ?? "";
    return {
      state,
      bubbles: bubbles.length,
      bubble: bubble && painted && rect ? {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        opacity: painted.opacity,
        fontSize: painted.fontSize,
        padding: `${painted.paddingTop}/${painted.paddingRight}/${painted.paddingBottom}/${painted.paddingLeft}`,
        radius: painted.borderTopLeftRadius,
        right: Math.round(window.innerWidth - rect.right),
        top: feedTop(rect),
      } : null,
      topWithinRow: rect && rowRect ? Math.round(rect.top - rowRect.top) : null,
      sameNode: Boolean(row && (row as HTMLElement).dataset.observedRow === "1"),
      sameBody: Boolean(bubble && (bubble as HTMLElement).dataset.observedBody === "1"),
      aside: (bubbleText ? rowText.replace(bubbleText, " ") : rowText).replace(/\s+/g, " ").trim(),
      /* What the bubble carries besides the words: the reference to the card
         this turn pointed at, and what the submission was carrying with it. */
      badge: (row?.querySelector("[data-selected-context]")?.textContent ?? "").replace(/\s+/g, " ").trim(),
      inBubble: (bubble?.textContent ?? "").replace(/\s+/g, " ").trim(),
      controls: [...(row?.querySelectorAll("button") ?? [])]
        .map((button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim())
        .filter(Boolean),
      /* Counted inside the conversation, and counting an inline picture too:
         an image-only send reaches the rollout as an inline `input_image`,
         which the feed renders from its own bytes rather than from a path. */
      transcriptAttachments: document.querySelectorAll(
        '[data-log-feed-scroller] img[src^="/api/inbox"], [data-log-feed-scroller] img[src^="data:image"]',
      ).length,
      phase: row?.getAttribute("data-message-row") ?? null,
      /* The queue's own word for this entry, kept in the record so a frame
         that reads oddly can be traced back to the state it was really in. */
      outboxState: row?.getAttribute("data-outbox-state") ?? null,
      queue: (window as unknown as { llvHost?: { queue(): unknown[] } }).llvHost?.queue() ?? [],
      overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      viewportWidth: window.innerWidth,
    };
  };

  /** What every DOM mutation between two frames said about the message. */
  interface Watch {
    /** Mutation batches observed since the mark. */
    batches: number;
    /** The most and the fewest copies of the message seen at ANY instant. */
    maxBubbles: number;
    minBubbles: number;
    /** Whether the marked row or its body ever left the document. */
    rowDetached: boolean;
    bodyDetached: boolean;
  }

  /**
   * Mark the row and its body, and start watching every mutation after it.
   *
   * Sampling at the end of each step cannot see a transient: the row being
   * unmounted and a canonical copy mounted in its place inside one 260 ms wait
   * reads exactly like an adoption two frames apart. So from the moment the
   * row exists, every mutation batch is counted — the most and the fewest
   * copies of the message that were ever on screen, and whether the very nodes
   * marked here ever left the document.
   */
  const MARK = () => {
    const row = document.querySelector("[data-message-row]")
      ?? document.querySelector("[data-outbox-entry]")
      ?? document.querySelector('[data-feed-kind="user"]');
    if (row) (row as HTMLElement).dataset.observedRow = "1";
    const bubbles = [...document.querySelectorAll("[data-user-bubble]")];
    const bubble = bubbles[bubbles.length - 1];
    if (bubble) (bubble as HTMLElement).dataset.observedBody = "1";
    const watch = { batches: 0, maxBubbles: 0, minBubbles: Number.MAX_SAFE_INTEGER, rowDetached: false, bodyDetached: false };
    const sample = () => {
      watch.batches += 1;
      const copies = [...document.querySelectorAll("[data-user-bubble]")].length;
      watch.maxBubbles = Math.max(watch.maxBubbles, copies);
      watch.minBubbles = Math.min(watch.minBubbles, copies);
      if (row && !document.contains(row)) watch.rowDetached = true;
      if (bubble && !document.contains(bubble)) watch.bodyDetached = true;
    };
    sample();
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    (window as unknown as { llvWatch: { watch: typeof watch; stop(): void } }).llvWatch = {
      watch, stop: () => observer.disconnect(),
    };
  };

  /** Everything the observer saw, and stop watching. */
  const WATCHED = () => {
    const held = (window as unknown as { llvWatch?: { watch: Watch; stop(): void } }).llvWatch;
    held?.stop();
    return held?.watch ?? null;
  };

  /** One message's rendering, as a person would describe it. Two frames with
      the same description are the same rendering, however far apart in the
      message's life they are. */
  const describeRendering = (reading: RowReading): string => JSON.stringify({
    bubble: reading.bubble ? { ...reading.bubble, top: undefined } : null,
    aside: reading.aside,
    inBubble: reading.inBubble,
    controls: reading.controls,
  });

  browserTest("one message keeps one rendering, and one node, from submit to transcript", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    fs.rmSync(LOOK, { recursive: true, force: true });
    fs.mkdirSync(LOOK, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const geometry: Record<string, RowReading> = {};
    /* What the observer saw BETWEEN the frames, per scenario. */
    const watches: Record<string, Watch | null> = {};
    /* The negative control: the same reading, after the row has deliberately
       been moved. It exists to prove the measurement can go red. */
    const moved: Record<string, { before: RowReading; after: RowReading }> = {};
    /* Per viewport: every rendering the ordinary send passed through. */
    const renderings: Record<string, Set<string>> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const viewport of VIEWPORTS) {
        for (const theme of THEMES) {
          for (const lang of LANGS) {
            /* ONE page for the whole walk: the transitions are the evidence. */
            const { context, page, pageErrors } = await openFixture(
              browser,
              `${served.base}?case=lifecycle&lang=${lang}`,
              { width: viewport.width, height: viewport.height },
              theme,
              lang,
              "no-preference",
              viewport.touch,
            );
            /* The agent's own copy of a pasted attachment. The fixture's fake
               transport cannot answer for it — an `<img src>` is a browser
               resource load and never reaches `fetch` — so it is served here,
               which is what makes the transcript's own attachment card a real
               picture rather than a missing-file chip. */
            await context.route("**/api/inbox*", (route) => route.fulfill({
              status: 200, contentType: "image/png", body: Buffer.from(TILE_PNG, "base64"),
            }));
            try {
              await page.waitForSelector('[data-evidence-case="lifecycle"]');
              await page.waitForSelector("textarea");
              for (const scenario of SCENARIOS) {
                /* A fresh window per scenario, and then ONE window for the
                   whole of it: a lifecycle is what this driver measures, and a
                   composer left mid-reconciliation by the previous scenario
                   would refuse the next submission outright. */
                await page.reload();
                await page.waitForSelector('[data-evidence-case="lifecycle"]');
                await page.waitForSelector("textarea");
                await page.evaluate(([id, hold]) => {
                  const host = (window as unknown as { llvHost: Record<string, (...args: unknown[]) => void> }).llvHost;
                  host.reset();
                  host.scenario(id);
                  if (hold) host.holdProvenance();
                }, [scenario.id, Boolean(scenario.holdProvenance)] as const);
                await page.waitForTimeout(60);
                let marked = false;
                for (const step of scenario.steps) {
                  if (step.act === "attach-and-select") {
                    await page.evaluate(() => (window as unknown as {
                      llvHost: { select(label: string): void };
                    }).llvHost.select("release-blockers"));
                    await page.fill("textarea", MESSAGE);
                    await page.setInputFiles('input[type="file"]', {
                      name: "stack-trace.png", mimeType: "image/png", buffer: Buffer.from(TILE_PNG, "base64"),
                    });
                    await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
                  } else if (step.act === "attach-document") {
                    await page.fill("textarea", MESSAGE);
                    await page.setInputFiles('input[type="file"]', {
                      name: "release-notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 release notes"),
                    });
                    await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
                  } else if (step.act === "attach-image-only") {
                    await page.setInputFiles('input[type="file"]', {
                      name: "stack-trace.png", mimeType: "image/png", buffer: Buffer.from(TILE_PNG, "base64"),
                    });
                    await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
                  } else if (step.act === "submit-button" || step.act === "submit-keyboard") {
                    if (!scenario.steps.some((candidate) => candidate.act.startsWith("attach"))) await page.fill("textarea", MESSAGE);
                    if (step.act === "submit-keyboard") {
                      await page.focus("textarea");
                      await page.keyboard.press("Enter");
                    } else {
                      await page.click('button[type="submit"]');
                    }
                  } else if (step.act === "settle") {
                    await page.evaluate((status) => (window as unknown as {
                      llvHost: { settle(value: string): void };
                    }).llvHost.settle(status), step.status);
                  } else if (step.act === "axes") {
                    await page.evaluate(([host, turn]) => (window as unknown as {
                      llvHost: { axes(host: string, turn: string): void };
                    }).llvHost.axes(host!, turn!), [step.host, step.turn]);
                  } else if (step.act === "echo") {
                    await page.evaluate(() => (window as unknown as {
                      llvHost: { echo(): void };
                    }).llvHost.echo());
                  } else if (step.act === "release-provenance") {
                    await page.evaluate(() => (window as unknown as {
                      llvHost: { releaseProvenance(): void };
                    }).llvHost.releaseProvenance());
                  } else if (step.act === "disclose") {
                    await page.click(step.target === "progress" ? "[data-outbox-progress]" : "[data-outbox-reason]");
                  }
                  await page.waitForTimeout(260);
                  const reading = await page.evaluate(READ, step.state) as RowReading;
                  expect(pageErrors).toEqual([]);
                  const key = `${scenario.id}-${step.state}-${viewport.name}-${theme}-${lang}`;
                  geometry[key] = reading;
                  const frame = `${scenario.id}-${step.state}-${viewport.name}-${theme}-${lang}.png`;
                  await page.screenshot({ path: path.join(OUT, frame), fullPage: true });
                  fs.copyFileSync(path.join(OUT, frame), path.join(LOOK, frame));
                  /* The ordinary send is the walk the churn is counted over:
                     the other scenarios are single states of the same row. */
                  if (scenario.id === "success" && theme === "dark" && lang === "en") {
                    (renderings[viewport.name] ??= new Set()).add(describeRendering(reading));
                  }
                  /* Mark the first frame that HAS a row, so every later frame
                     answers whether that row survived the transition — and
                     start watching every mutation from that instant on. */
                  if (!marked && reading.bubbles > 0) {
                    await page.evaluate(MARK);
                    marked = true;
                  }
                }
                const suffix = `${viewport.name}-${theme}-${lang}`;
                watches[`${scenario.id}-${suffix}`] = await page.evaluate(WATCHED) as Watch | null;
                if (scenario.id === "success") {
                  /* THE NEGATIVE CONTROL. Everything above asserts that the
                     message did not move; an assertion that cannot fail is not
                     evidence, so the row is moved on purpose — a spacer pushed
                     in above it, which is what a re-mounted row elsewhere in
                     the list looks like — and the same reading is taken again.
                     The stable coordinate must see it; the row-relative one
                     the driver used to take must not. */
                  const before = await page.evaluate(READ, "moved-before") as RowReading;
                  const shifted = await page.evaluate(() => {
                    const wrapper = document.querySelector("[data-message-row]")?.closest("[data-feed-kind]");
                    if (!wrapper?.parentElement) return false;
                    const spacer = document.createElement("div");
                    spacer.style.height = "120px";
                    wrapper.parentElement.insertBefore(spacer, wrapper);
                    return true;
                  });
                  expect({ suffix, shifted }).toEqual({ suffix, shifted: true });
                  await page.waitForTimeout(60);
                  moved[suffix] = { before, after: await page.evaluate(READ, "moved-after") as RowReading };
                }
              }
            } finally {
              await context.close();
            }
          }
        }
      }
    } finally {
      /* Written before the assertions so a run that fails still leaves the
         evidence it collected — which is how the before/after counts are
         taken against a build that does not satisfy the claim yet. */
      fs.writeFileSync(
        path.join(EVIDENCE, "one-row.json"),
        `${JSON.stringify({
          distinctRenderings: Object.fromEntries(
            Object.entries(renderings).map(([viewport, set]) => [viewport, set.size]),
          ),
          renderings: Object.fromEntries(
            Object.entries(renderings).map(([viewport, set]) => [viewport, [...set]]),
          ),
          watches,
          moved,
          readings: geometry,
        }, null, 2)}\n`,
      );
      await browser?.close();
      served.stop();
    }

    for (const [key, reading] of Object.entries(geometry)) {
      /* Exactly one copy of the message at every instant of every scenario —
         never the local row beside the transcript's own record. The one frame
         taken BEFORE a submission (the staged attachment and the selected
         card, still in the composer) is the only one with none. */
      const expected = reading.state === "prepared" ? 0 : 1;
      expect({ key, bubbles: reading.bubbles }).toEqual({ key, bubbles: expected });
      expect({ key, overflowX: reading.overflowX }).toEqual({ key, overflowX: 0 });
    }

    /* What happened BETWEEN the frames. From the instant the row existed until
       the last step of its scenario, every mutation batch was counted: the
       message was on screen exactly once at every one of them, and the row
       and the body marked at the start never left the document. A transient
       second copy — the defect itself — cannot slip between two samples. */
    for (const [key, watch] of Object.entries(watches)) {
      expect({ key, watched: Boolean(watch) }).toEqual({ key, watched: true });
      expect({
        key,
        max: watch!.maxBubbles, min: watch!.minBubbles,
        rowDetached: watch!.rowDetached, bodyDetached: watch!.bodyDetached,
      }).toEqual({ key, max: 1, min: 1, rowDetached: false, bodyDetached: false });
      expect({ key, batches: watch!.batches > 1 }).toEqual({ key, batches: true });
    }

    /* And the negative control: with the row deliberately pushed down inside
       the feed, the reading the assertions above compare MUST differ. The
       coordinate the driver used to take — the bubble's top inside its own
       row — does not notice, which is why it was replaced. */
    for (const [suffix, pair] of Object.entries(moved)) {
      expect({ suffix, same: JSON.stringify(pair.after.bubble) === JSON.stringify(pair.before.bubble) })
        .toEqual({ suffix, same: false });
      expect({ suffix, moved: pair.after.bubble!.top - pair.before.bubble!.top > 100 })
        .toEqual({ suffix, moved: true });
      expect({ suffix, blind: pair.after.topWithinRow }).toEqual({ suffix, blind: pair.before.topWithinRow });
      /* Nothing else about the bubble changed: it is the same bubble, moved. */
      expect({ suffix, width: pair.after.bubble!.width }).toEqual({ suffix, width: pair.before.bubble!.width });
    }

    /* The claim, in one number: an ordinary send passes through ONE rendering
       while it is unconfirmed and ONE once it has arrived — and the second is
       already the transcript's own, so nothing changes when the transcript
       catches up. */
    for (const viewport of VIEWPORTS) {
      expect({ viewport: viewport.name, distinct: renderings[viewport.name]?.size }).toEqual({
        viewport: viewport.name, distinct: 2,
      });
    }

    const at = (key: string) => geometry[key]!;
    for (const viewport of VIEWPORTS) {
      for (const theme of THEMES) {
        for (const lang of LANGS) {
          const suffix = `${viewport.name}-${theme}-${lang}`;
          const submitted = at(`success-submitted-${suffix}`);
          const accepted = at(`success-accepted-${suffix}`);
          const confirmed = at(`success-confirmed-${suffix}`);
          const transcript = at(`success-transcript-${suffix}`);
          /* The phone's own defect: the optimistic row was capped at 75% and
             dimmed, its canonical replacement at 86% and full strength. They
             are one rendering now, so every frame of the walk agrees — down to
             where the bubble sits inside its own row. */
          expect({ suffix, bubble: accepted.bubble }).toEqual({ suffix, bubble: submitted.bubble });
          expect({ suffix, bubble: confirmed.bubble }).toEqual({ suffix, bubble: submitted.bubble });
          expect({ suffix, bubble: transcript.bubble }).toEqual({ suffix, bubble: submitted.bubble });
          /* And it is the SAME node, through every receipt and through the
             transcript's own record arriving — never a replacement that looks
             the same. */
          for (const step of [accepted, confirmed, transcript]) {
            expect({ suffix, state: step.state, sameNode: step.sameNode, sameBody: step.sameBody })
              .toEqual({ suffix, state: step.state, sameNode: true, sameBody: true });
          }
          /* The only difference the whole walk shows is the affordance. */
          expect({ suffix, controls: confirmed.controls }).toEqual({ suffix, controls: transcript.controls });
          expect(submitted.controls).not.toEqual(confirmed.controls);
          expect({ suffix, phase: transcript.phase }).toEqual({ suffix, phase: "confirmed" });

          /* Every other non-failure scenario runs to the same end, and the same
             two things are true of each: the message keeps the node it was
             painted on, and it does not move. A park behind a turn and a wait
             for a host that is coming back are detours, not different
             messages. */
          for (const id of ["queued-behind-turn", "held-for-host"] as const) {
            const start = at(`${id}-submitted-${suffix}`);
            const arrived = at(`${id}-transcript-${suffix}`);
            expect({ suffix, id, bubble: arrived.bubble }).toEqual({ suffix, id, bubble: start.bubble });
            expect({ suffix, id, sameNode: arrived.sameNode, sameBody: arrived.sameBody })
              .toEqual({ suffix, id, sameNode: true, sameBody: true });
            expect({ suffix, id, phase: arrived.phase }).toEqual({ suffix, id, phase: "confirmed" });
          }

          /* A lost acknowledgement never reads as a message that was not sent,
             and what it offers is a question, never a second send. */
          const unknown = at(`lost-acknowledgement-lost-acknowledgement-${suffix}`);
          expect({ suffix, phase: unknown.phase }).toEqual({ suffix, phase: "pending" });
          expect(unknown.aside).toContain(translate(lang, "outbox.awaitingConfirmation"));
          const unknownOpen = at(`lost-acknowledgement-lost-acknowledgement-open-${suffix}`);
          expect(unknownOpen.aside).toContain(translate(lang, "composer.deliveryChecking"));
          expect(unknownOpen.controls).toContain(translate(lang, "outbox.action.checkStatus"));
          expect(unknownOpen.controls).not.toContain(translate(lang, "outbox.action.takeBack"));
          expect(unknownOpen.controls).not.toContain(translate(lang, "outbox.action.retry"));
          /* Opening the evidence never moves the message itself. */
          expect({ suffix, bubble: unknownOpen.bubble }).toEqual({ suffix, bubble: unknown.bubble });
          /* And when the transcript then carries the message, that record is
             the answer the wire never gave. It lands IN the row the operator
             already had: one bubble, the same node, in the same place — not a
             canonical copy mounted beside a spinner (round-4 P1). */
          const unknownArrived = at(`lost-acknowledgement-transcript-${suffix}`);
          expect({ suffix, bubbles: unknownArrived.bubbles }).toEqual({ suffix, bubbles: 1 });
          expect({ suffix, sameNode: unknownArrived.sameNode, sameBody: unknownArrived.sameBody })
            .toEqual({ suffix, sameNode: true, sameBody: true });
          expect({ suffix, phase: unknownArrived.phase }).toEqual({ suffix, phase: "confirmed" });
          expect({ suffix, bubble: unknownArrived.bubble }).toEqual({ suffix, bubble: unknown.bubble });
          /* It reads as arrived, because it arrived: no affordance, and none
             of the wording of an unsettled delivery. */
          expect(unknownArrived.aside).not.toContain(translate(lang, "outbox.awaitingConfirmation"));
          expect(unknownArrived.controls).not.toContain(translate(lang, "outbox.action.checkStatus"));

          /* A proven failure: a concise reason in the operator's language and
             exactly ONE thing to do, with the runtime's English one tap away. */
          const failed = at(`safe-failure-failed-${suffix}`);
          expect({ suffix, phase: failed.phase }).toEqual({ suffix, phase: "failed" });
          expect(failed.aside).toContain(translate(lang, "outbox.failure.hostBusy"));
          expect(failed.aside).not.toContain("contended attempts");
          const actions = failed.controls.filter((label) =>
            label !== translate(lang, "feed.copyMd") && label !== translate(lang, "outbox.failure.hostBusy"));
          expect({ suffix, actions }).toEqual({ suffix, actions: [translate(lang, "outbox.action.retry")] });
          const failedOpen = at(`safe-failure-failed-open-${suffix}`);
          expect(failedOpen.aside).toContain(FAILURE_RAW);
          expect({ suffix, bubble: failedOpen.bubble }).toEqual({ suffix, bubble: failed.bubble });

          /* A submission that carried an image and a reference to a card keeps
             BOTH on its row, through preparation, confirmation and the
             transcript's own record arriving. The attachment line used to
             VANISH at adoption, which shrank the bubble by 19 px on the phone
             at the one moment this slice promises nothing moves (round-4 P2) —
             so the caption is asserted at every step, and the bubble's own box
             is asserted to be byte-identical across all three. */
          const withAttachment = at(`attachment-and-context-submitted-with-attachment-${suffix}`);
          const attachmentConfirmed = at(`attachment-and-context-attachment-confirmed-${suffix}`);
          const attachmentTranscript = at(`attachment-and-context-attachment-transcript-${suffix}`);
          const caption = translate(lang, "composer.imagesCount", { count: 1 });
          for (const step of [withAttachment, attachmentConfirmed, attachmentTranscript]) {
            expect({ suffix, state: step.state, badge: step.badge.includes("release-blockers") })
              .toEqual({ suffix, state: step.state, badge: true });
            expect({ suffix, state: step.state, caption: step.inBubble.includes(caption) })
              .toEqual({ suffix, state: step.state, caption: true });
            expect({ suffix, state: step.state, bubble: step.bubble })
              .toEqual({ suffix, state: step.state, bubble: withAttachment.bubble });
          }
          expect({ suffix, phase: attachmentTranscript.phase }).toEqual({ suffix, phase: "confirmed" });
          expect({ suffix, sameNode: attachmentTranscript.sameNode, sameBody: attachmentTranscript.sameBody })
            .toEqual({ suffix, sameNode: true, sameBody: true });
          /* The picture itself arrives as the conversation's OWN row, once,
             and only once the transcript carries it — so the caption on the
             bubble is a caption about the submission, never a second copy of
             the attachment. */
          expect({ suffix, cards: withAttachment.transcriptAttachments }).toEqual({ suffix, cards: 0 });
          expect({ suffix, cards: attachmentTranscript.transcriptAttachments }).toEqual({ suffix, cards: 1 });

          /* A DOCUMENT rides the same row with its own sentence, and nothing
             about that row changes through confirmation or adoption either.
             The transcript carries no picture for it, which is exactly why the
             caption is the only thing that can say what was carried. */
          const documentSteps = ["submitted-with-document", "document-confirmed", "document-transcript"] as const;
          const documentCaption = translate(lang, "composer.attachmentsCount", { count: 1 });
          const firstDocument = at(`document-attachment-${documentSteps[0]}-${suffix}`);
          for (const state of documentSteps) {
            const step = at(`document-attachment-${state}-${suffix}`);
            expect({ suffix, state, caption: step.inBubble.includes(documentCaption) })
              .toEqual({ suffix, state, caption: true });
            expect({ suffix, state, bubble: step.bubble }).toEqual({ suffix, state, bubble: firstDocument.bubble });
            expect({ suffix, state, cards: step.transcriptAttachments }).toEqual({ suffix, state, cards: 0 });
          }
          expect({ suffix, phase: at(`document-attachment-document-transcript-${suffix}`).phase })
            .toEqual({ suffix, phase: "confirmed" });

          /* And a send that is nothing but a picture: no words for a record to
             recognise it by, so it is recognised by the delivery's identity
             instead — with the same caption, the same box and the same place
             in the conversation through its receipt AND through the engine's
             own record of it arriving. */
          const imageOnlySteps = ["submitted-image-only", "image-only-confirmed", "image-only-transcript"] as const;
          const imageOnly = at(`image-only-submitted-image-only-${suffix}`);
          for (const state of imageOnlySteps) {
            const step = at(`image-only-${state}-${suffix}`);
            expect({ suffix, state, caption: step.inBubble }).toEqual({ suffix, state, caption });
            /* The whole box AND the coordinate: `bubble` carries `top`, the
               offset inside the conversation's own scrolled content, so a row
               pushed down by a picture inserted above it fails here. */
            expect({ suffix, state, bubble: step.bubble }).toEqual({ suffix, state, bubble: imageOnly.bubble });
            /* The first frame is where the node is MARKED, so it cannot
               answer whether it survived anything; every later one must. */
            if (state !== imageOnlySteps[0]) {
              expect({ suffix, state, sameNode: step.sameNode, sameBody: step.sameBody })
                .toEqual({ suffix, state, sameNode: true, sameBody: true });
            }
          }
          /* The picture itself arrives once, as the conversation's own row
             below the message — never a second copy of what the caption
             already says, and never before the record carries it. */
          const imageOnlyTranscript = at(`image-only-image-only-transcript-${suffix}`);
          expect({ suffix, cards: imageOnly.transcriptAttachments }).toEqual({ suffix, cards: 0 });
          expect({ suffix, cards: imageOnlyTranscript.transcriptAttachments }).toEqual({ suffix, cards: 1 });
          expect({ suffix, phase: imageOnlyTranscript.phase }).toEqual({ suffix, phase: "confirmed" });

          /* The document's own arrival, in the same two coordinates. Its
             delivered text is the operator's words plus the inbox path the
             route folded in, so nothing about the record's TEXT matches the
             row — and the row stays exactly where and what it was. */
          const documentTranscript = at(`document-attachment-document-transcript-${suffix}`);
          expect({ suffix, bubble: documentTranscript.bubble }).toEqual({ suffix, bubble: firstDocument.bubble });
          expect({ suffix, sameNode: documentTranscript.sameNode, sameBody: documentTranscript.sameBody })
            .toEqual({ suffix, sameNode: true, sameBody: true });

          /* The join held open for the whole walk. Every frame after the first
             is the node the first one marked, in the same box at the same
             place in the conversation — through the record's arrival AND
             through the read finally answering, which must change nothing. */
          const walks = [
            ["document-held-join", ["held-submitted-with-document", "held-document-confirmed", "held-document-transcript", "held-document-released"]],
            ["image-only-held-join", ["held-submitted-image-only", "held-image-only-confirmed", "held-image-only-transcript", "held-image-only-released"]],
            ["lost-ack-held-join", ["held-lost-acknowledgement", "held-lost-ack-transcript", "held-lost-ack-released"]],
            ["claude-canonical", ["claude-submitted", "claude-confirmed", "claude-transcript"]],
          ] as const;
          for (const [id, states] of walks) {
            const start = at(`${id}-${states[0]}-${suffix}`);
            for (const state of states.slice(1)) {
              const step = at(`${id}-${state}-${suffix}`);
              expect({ suffix, id, state, bubble: step.bubble }).toEqual({ suffix, id, state, bubble: start.bubble });
              expect({ suffix, id, state, sameNode: step.sameNode, sameBody: step.sameBody })
                .toEqual({ suffix, id, state, sameNode: true, sameBody: true });
            }
          }
          /* The document binds while the read is still open: arrived, its own
             words, its caption, and no picture of a file that is not one. */
          const heldDocument = at(`document-held-join-held-document-transcript-${suffix}`);
          expect({ suffix, phase: heldDocument.phase }).toEqual({ suffix, phase: "confirmed" });
          expect({ suffix, caption: heldDocument.inBubble.includes(documentCaption) }).toEqual({ suffix, caption: true });
          expect({ suffix, cards: heldDocument.transcriptAttachments }).toEqual({ suffix, cards: 0 });
          /* The picture binds while the read is open, and arrives once. */
          for (const state of ["held-image-only-transcript", "held-image-only-released"] as const) {
            const step = at(`image-only-held-join-${state}-${suffix}`);
            expect({ suffix, state, phase: step.phase }).toEqual({ suffix, state, phase: "confirmed" });
            expect({ suffix, state, cards: step.transcriptAttachments }).toEqual({ suffix, state, cards: 1 });
          }
          /* The lost acknowledgement's record waits for the join: still the
             one pending row with its question, not settled by its words. */
          const heldLost = at(`lost-ack-held-join-held-lost-ack-transcript-${suffix}`);
          expect({ suffix, phase: heldLost.phase }).toEqual({ suffix, phase: "pending" });
          expect(heldLost.aside).toContain(translate(lang, "outbox.awaitingConfirmation"));
          const releasedLost = at(`lost-ack-held-join-held-lost-ack-released-${suffix}`);
          expect({ suffix, phase: releasedLost.phase }).toEqual({ suffix, phase: "confirmed" });
          /* Claude: one bubble (the global count above), the reference and the
             caption carried through, and the picture exactly once. */
          const claudeArrived = at(`claude-canonical-claude-transcript-${suffix}`);
          expect({ suffix, phase: claudeArrived.phase }).toEqual({ suffix, phase: "confirmed" });
          expect({ suffix, badge: claudeArrived.badge.includes("release-blockers") }).toEqual({ suffix, badge: true });
          expect({ suffix, caption: claudeArrived.inBubble.includes(caption) }).toEqual({ suffix, caption: true });
          expect({ suffix, cards: at(`claude-canonical-claude-confirmed-${suffix}`).transcriptAttachments })
            .toEqual({ suffix, cards: 0 });
          expect({ suffix, cards: claudeArrived.transcriptAttachments }).toEqual({ suffix, cards: 1 });
        }
      }
    }
  }, 1_800_000);

  /*
   * #1950 round 3: equal text never decides for a submission with an identity.
   *
   * Two cases the final review reproduced, walked in the same mounted window:
   *
   *  - `twin-reversed`: two admitted sends of the same words, and only the
   *    second one's record lands. The first is still delivering. It used to
   *    vanish — a count of matching records retired it — and the second
   *    jumped up into its place.
   *  - `foreign-equal-text`: one admitted send beside an equal-text record
   *    naming a delivery the registry cannot resolve. It used to be claimed by
   *    its words: the admitted row went confirmed and kept the foreign
   *    record's anchor as its own.
   *
   * Every message row is read by its submission, with its place in the
   * conversation's scrolled content, and every DOM mutation between frames is
   * watched, so a row that was gone for one batch is caught. Frames go to the
   * look directory with a `round-3-` prefix, beside the earlier rounds'.
   */
  const ROUND3 = [
    { id: "twin-reversed", arrange: ["key-twin-first", "key-twin-second"], steps: [
      { state: "before", records: [] as string[] },
      { state: "after-second-echo", records: ["key-twin-second"] },
      { state: "after-first-echo", records: ["key-twin-second", "key-twin-first"] },
    ] },
    { id: "foreign-equal-text", arrange: ["key-admitted"], steps: [
      { state: "before", records: [] as string[] },
      { state: "foreign-arrived", records: ["key-somebody-else"] },
      { state: "own-arrived", records: ["key-somebody-else", "key-admitted"] },
    ] },
  ] as const;

  interface Round3Row { id: string | null; phase: string | null; top: number; height: number; sameNode: boolean; progress: number }
  interface Round3Reading { state: string; bubbles: number; rows: Round3Row[] }

  const READ_ROWS = (state: string): Round3Reading => {
    const scroller = document.querySelector("[data-log-feed-scroller]") as HTMLElement | null;
    const origin = scroller?.getBoundingClientRect().top ?? 0;
    const offset = scroller?.scrollTop ?? window.scrollY;
    const rows = ([...document.querySelectorAll("[data-message-row]")] as HTMLElement[]).map((row) => {
      const box = row.getBoundingClientRect();
      return {
        /* The mark set on the first frame names the submission and proves
           the node is that frame's; a confirmed row need not publish its
           entry id, so a row without the mark is identified by what it does
           publish, and reads as a new node. */
        id: row.dataset.round3Mark ?? row.getAttribute("data-outbox-entry"),
        phase: row.getAttribute("data-message-row"),
        top: Math.round((box.top - origin + offset) * 2) / 2,
        height: Math.round(box.height * 2) / 2,
        sameNode: row.dataset.round3Mark !== undefined,
        progress: row.querySelectorAll("[data-outbox-progress]").length,
      };
    });
    return {
      state,
      bubbles: [...document.querySelectorAll("[data-user-bubble]")].length,
      rows,
    };
  };

  /** Mark every row by its submission and count, per mutation batch, the
      copies on screen and whether any marked row left the document. */
  const MARK_ROWS = () => {
    const marked = ([...document.querySelectorAll("[data-message-row]")] as HTMLElement[]);
    for (const row of marked) row.dataset.round3Mark = row.getAttribute("data-outbox-entry") ?? "";
    const watch = { batches: 0, minBubbles: Number.MAX_SAFE_INTEGER, maxBubbles: 0, detached: [] as string[] };
    const sample = () => {
      watch.batches += 1;
      const copies = [...document.querySelectorAll("[data-user-bubble]")].length;
      watch.minBubbles = Math.min(watch.minBubbles, copies);
      watch.maxBubbles = Math.max(watch.maxBubbles, copies);
      for (const row of marked) {
        const id = row.dataset.round3Mark ?? "";
        if (!document.contains(row) && !watch.detached.includes(id)) watch.detached.push(id);
      }
    };
    sample();
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    (window as unknown as { llvRound3: { watch: typeof watch; stop(): void } }).llvRound3 = { watch, stop: () => observer.disconnect() };
  };
  const ROUND3_WATCHED = () => {
    const held = (window as unknown as { llvRound3?: { watch: unknown; stop(): void } }).llvRound3;
    held?.stop();
    return held?.watch ?? null;
  };

  browserTest("round 3: an equal-text record never takes or hides an admitted row", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    fs.mkdirSync(LOOK, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const readings: Record<string, Round3Reading> = {};
    const watches: Record<string, unknown> = {};
    try {
      browser = await chromium.launch(LAUNCH);
      for (const viewport of VIEWPORTS) {
        const { context, page, pageErrors } = await openFixture(
          browser,
          `${served.base}?case=lifecycle&lang=en`,
          { width: viewport.width, height: viewport.height },
          "dark",
          "en",
          "no-preference",
          viewport.touch,
        );
        try {
          for (const scenario of ROUND3) {
            await page.reload();
            await page.waitForSelector('[data-evidence-case="lifecycle"]');
            await page.waitForSelector("textarea");
            await page.evaluate(([id, keys]) => {
              const host = (window as unknown as { llvHost: { reset(): void; scenario(id: string): void; arrange(keys: string[]): void } }).llvHost;
              host.reset();
              host.scenario(id);
              host.arrange(keys);
            }, [scenario.id, [...scenario.arrange]] as [string, string[]]);
            await page.waitForTimeout(260);
            for (const step of scenario.steps) {
              if (step.records.length) {
                await page.evaluate((keys) => (window as unknown as {
                  llvHost: { records(keys: string[]): void };
                }).llvHost.records(keys), [...step.records]);
                await page.waitForTimeout(400);
              }
              const reading = await page.evaluate(READ_ROWS, step.state) as Round3Reading;
              expect(pageErrors).toEqual([]);
              const key = `${scenario.id}-${step.state}-${viewport.name}`;
              readings[key] = reading;
              const frame = `round-3-${scenario.id}-${step.state}-${viewport.name}.png`;
              await page.screenshot({ path: path.join(OUT, frame), fullPage: true });
              fs.copyFileSync(path.join(OUT, frame), path.join(LOOK, frame));
              if (step.state === "before") await page.evaluate(MARK_ROWS);
            }
            watches[`${scenario.id}-${viewport.name}`] = await page.evaluate(ROUND3_WATCHED);
          }
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser?.close();
      served.stop();
    }
    fs.writeFileSync(path.join(EVIDENCE, "round-3.json"), `${JSON.stringify({ readings, watches }, null, 2)}\n`);

    for (const viewport of VIEWPORTS) {
      const at = (scenario: string, state: string) => readings[`${scenario}-${state}-${viewport.name}`]!;
      const row = (reading: Round3Reading, id: string) => reading.rows.find((candidate) => candidate.id === id);
      const suffix = viewport.name;

      /* Two admitted equal-text sends, the second's record first. */
      const before = at("twin-reversed", "before");
      const half = at("twin-reversed", "after-second-echo");
      const both = at("twin-reversed", "after-first-echo");
      expect({ suffix, rows: before.rows.map((entry) => [entry.id, entry.phase]) })
        .toEqual({ suffix, rows: [["key-twin-first", "pending"], ["key-twin-second", "pending"]] });
      expect({ suffix, rows: half.rows.map((entry) => [entry.id, entry.phase, entry.sameNode]) })
        .toEqual({ suffix, rows: [["key-twin-first", "pending", true], ["key-twin-second", "confirmed", true]] });
      /* Nothing moved: the first keeps its place while it waits, and the
         second takes its own record where it already was. */
      expect({ suffix, first: row(half, "key-twin-first")!.top }).toEqual({ suffix, first: row(before, "key-twin-first")!.top });
      expect({ suffix, second: row(half, "key-twin-second")!.top }).toEqual({ suffix, second: row(before, "key-twin-second")!.top });
      expect({ suffix, progress: row(half, "key-twin-first")!.progress }).toEqual({ suffix, progress: 1 });
      expect({ suffix, bubbles: half.bubbles }).toEqual({ suffix, bubbles: 2 });
      /* Then the first's own record: both confirmed, each at its own record. */
      expect({ suffix, phases: both.rows.map((entry) => entry.phase) }).toEqual({ suffix, phases: ["confirmed", "confirmed"] });
      expect({ suffix, same: both.rows.every((entry) => entry.sameNode) }).toEqual({ suffix, same: true });
      expect({ suffix, bubbles: both.bubbles }).toEqual({ suffix, bubbles: 2 });
      expect({ suffix, order: both.rows.map((entry) => entry.id) }).toEqual({ suffix, order: ["key-twin-second", "key-twin-first"] });
      expect({ suffix, watch: watches[`twin-reversed-${suffix}`] })
        .toMatchObject({ suffix, watch: { minBubbles: 2, maxBubbles: 2, detached: [] } });

      /* An admitted row beside a foreign equal-text record. */
      const alone = at("foreign-equal-text", "before");
      const foreign = at("foreign-equal-text", "foreign-arrived");
      const own = at("foreign-equal-text", "own-arrived");
      expect({ suffix, rows: alone.rows.map((entry) => [entry.id, entry.phase]) })
        .toEqual({ suffix, rows: [["key-admitted", "pending"]] });
      const waiting = row(foreign, "key-admitted")!;
      expect({ suffix, phase: waiting.phase, same: waiting.sameNode, progress: waiting.progress })
        .toEqual({ suffix, phase: "pending", same: true, progress: 1 });
      /* The foreign record is a message of its own. */
      expect({ suffix, bubbles: foreign.bubbles }).toEqual({ suffix, bubbles: 2 });
      const adopted = row(own, "key-admitted")!;
      expect({ suffix, phase: adopted.phase, same: adopted.sameNode }).toEqual({ suffix, phase: "confirmed", same: true });
      expect({ suffix, bubbles: own.bubbles }).toEqual({ suffix, bubbles: 2 });
      expect({ suffix, watch: watches[`foreign-equal-text-${suffix}`] }).toMatchObject({ suffix, watch: { detached: [] } });
    }
  }, 600_000);
});


describe("older history of a long conversation keeps its rows, its frames and its text", () => {
  /*
   * A 2,800-line Claude conversation whose window starts at its last 400
   * lines, walked to its start with the Home key. Every page is parsed with the
   * rows of the window already on screen: a row keeps its DOM node from the
   * first page to the last, frame times are recorded, and the text the
   * browser skips for being off screen (`content-visibility: auto`) is still
   * found by find-in-page and still selected by a drag that crosses it.
   *
   * Frames go to `LLV_LONG_HISTORY_OUT` (default `.artifacts/long-history/`),
   * which is not committed; the numbers go to the same directory as JSON.
   */
  const OUT = path.resolve(process.env.LLV_LONG_HISTORY_OUT ?? ".artifacts/long-history");

  interface WalkReading {
    cpu: number;
    loads: number;
    historyStart: number;
    reachedStartMs: number;
    frames: number;
    over50: number;
    over100: number;
    maxFrameMs: number;
    slowFrames: { index: number; ms: number }[];
    longTaskMaxMs: number;
    keptNodes: number;
    markedNodes: number;
    rows: number;
    contentVisibility: string;
  }

  browserTest("the Home key walks to the start without remounting a row and records frame times", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    const readings: WalkReading[] = [];
    try {
      browser = await chromium.launch(LAUNCH);
      for (const cpu of [1, 4]) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=long-history&turns=700`, { width: 1280, height: 800 }, "dark");
        try {
          const client = await context.newCDPSession(page);
          if (cpu > 1) await client.send("Emulation.setCPUThrottlingRate", { rate: cpu });
          const scroller = page.locator("[data-log-feed-scroller]");
          await scroller.waitFor();
          await page.waitForFunction(() => document.querySelectorAll("[data-feed-key]").length > 20);
          /* Tag the rows of the first window; React leaves attributes it did
             not set alone, so a tag survives exactly as long as the node does. */
          const markedNodes = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll("[data-feed-key]"));
            for (const row of rows) row.setAttribute("data-first-window", "1");
            (window as unknown as { __long: { frames: number[]; longTasks: number[] } }).__long = { frames: [], longTasks: [] };
            const state = (window as unknown as { __long: { frames: number[]; longTasks: number[] } }).__long;
            try { new PerformanceObserver((list) => { for (const entry of list.getEntries()) state.longTasks.push(entry.duration); }).observe({ type: "longtask" }); } catch { /* unsupported */ }
            let last = performance.now();
            const tick = (now: number) => { state.frames.push(now - last); last = now; requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
            return rows.length;
          });
          const startedAt = Date.now();
          await scroller.hover();
          let reached = false;
          for (let step = 0; step < 400; step += 1) {
            await page.evaluate(() => (document.querySelector("[data-log-feed-scroller]") as HTMLElement).focus({ preventScroll: true }));
            await page.keyboard.press("Home");
            await page.waitForTimeout(30);
            const atStart = await page.evaluate(() => {
              const el = document.querySelector("[data-log-feed-scroller]") as HTMLElement;
              return /start of the conversation/.test(el.textContent ?? "") && el.scrollTop < 5;
            });
            if (atStart) { reached = true; break; }
          }
          const reachedStartMs = Date.now() - startedAt;
          await page.waitForTimeout(300);
          const reading = await page.evaluate(() => {
            const state = (window as unknown as { __long: { frames: number[]; longTasks: number[] } }).__long;
            const frames = state.frames.slice(1);
            const rows = Array.from(document.querySelectorAll("[data-feed-key]"));
            return {
              loads: (window as unknown as { llvHistory: { loads: () => number } }).llvHistory.loads(),
              historyStart: (window as unknown as { llvHistory: { start: () => number } }).llvHistory.start(),
              frames: frames.length,
              over50: frames.filter((ms) => ms > 50).length,
              over100: frames.filter((ms) => ms > 100).length,
              maxFrameMs: Math.round(Math.max(0, ...frames)),
              slowFrames: frames.map((ms, index) => ({ index, ms: Math.round(ms) })).filter((frame) => frame.ms > 100),
              longTaskMaxMs: Math.round(Math.max(0, ...state.longTasks)),
              keptNodes: rows.filter((row) => row.hasAttribute("data-first-window")).length,
              rows: rows.length,
              contentVisibility: getComputedStyle(rows[0]!).contentVisibility,
            };
          });
          expect(pageErrors).toEqual([]);
          /* The walk ends at the start of the history, never by running out of
             presses: a walk stuck on a stalled auto-reveal must fail here. */
          expect(reached).toBe(true);
          expect(reading.historyStart).toBe(0);
          readings.push({ cpu, reachedStartMs, markedNodes, ...reading });
          fs.writeFileSync(path.join(OUT, "walk.json"), JSON.stringify(readings, null, 2));
          await page.screenshot({ path: path.join(OUT, `at-start-cpu${cpu}.png`) });

          /* Row geometry stays honest: rows off screen are skipped, rows on
             screen are laid out, and nothing scrolls sideways. */
          expect(reading.contentVisibility).toBe("auto");
          expect(reading.loads).toBeGreaterThanOrEqual(1);
          /* Every row of the first window is the same DOM node it was. */
          expect(reading.keptNodes).toBe(markedNodes);
          /* The operator deferred the absolute frame-time target. Both CPU
             runs retain their measurements in walk.json; reaching the start,
             node reuse, find-in-page and selection remain correctness gates. */

          if (cpu === 1) {
            /* Find-in-page reaches text in rows the browser skipped: from the
               start, ask for a row near the end of the loaded history. */
            await page.evaluate(() => { (document.querySelector("[data-log-feed-scroller]") as HTMLElement).scrollTop = 0; getSelection()?.removeAllRanges(); });
            const found = await page.evaluate(() => (window as unknown as { find: (text: string) => boolean }).find("heliotrope-650"));
            expect(found).toBe(true);
            const foundText = await page.evaluate(() => getSelection()?.toString() ?? "");
            expect(foundText).toContain("heliotrope-650");

            /* A selection that starts in the first row and ends hundreds of
               rows later holds the text of both ends and of the rows between,
               skipped or not. */
            const copied = await page.evaluate(() => {
              const rows = Array.from(document.querySelectorAll("[data-feed-key]"));
              const first = rows[0]!;
              const last = rows[Math.min(rows.length - 1, 300)]!;
              const range = document.createRange();
              range.setStartBefore(first);
              range.setEndAfter(last);
              const selection = getSelection()!;
              selection.removeAllRanges();
              selection.addRange(range);
              return selection.toString();
            });
            expect(copied).toContain("heliotrope-0");
            expect(copied).toContain("heliotrope-1");
            expect(copied.length).toBeGreaterThan(5_000);
          }
        } finally {
          await context.close();
        }
      }
      fs.writeFileSync(path.join(OUT, "walk.json"), JSON.stringify(readings, null, 2));
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 300_000);

  /*
   * The own-message step row reads the feed on every scroll frame
   * (docs/design/own-message-steps.md). Over twenty-five days of an
   * orchestrator's conversation, all of it on the page (225 messages of the
   * operator's), one reading takes no selector pass over the feed and a wheel
   * through the history costs what it costs without the row. The numbers go
   * to the same directory, as `own-message-steps.json`.
   */
  const DAYS = 25;
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;

  browserTest("one reading per frame is a few bisections, and frame times stay inside the pane's own spread", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch(LAUNCH);
      const run = async (row: boolean) => {
        const { context, page, pageErrors } = await openFixture(browser!, `${served.base}?case=own-message-steps&days=${DAYS}&row=${row ? 1 : 0}`, { width: 1280, height: 800 }, "dark", "en", "reduce");
        try {
          await page.locator("[data-own-message]").first().waitFor();
          /* Bring the whole history onto the page, as a reader at the top does. */
          await page.evaluate(async (own) => {
            const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
            for (const deadline = performance.now() + 60_000; scroller.querySelectorAll("[data-own-message]").length < own && performance.now() < deadline;) {
              scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
              if (scroller.scrollTop === 0) scroller.dispatchEvent(new Event("scroll")); else scroller.scrollTop = 0;
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
          }, DAYS * 9);
          expect(await page.locator("[data-own-message]").count()).toBe(DAYS * 9);
          const rows = await page.locator("[data-feed-key]").count();
          const reading = row ? await page.evaluate(() => (window as unknown as { ownSteps: { readCost: (runs: number) => { medianMs: number; meanMs: number; selectorPasses: number } } }).ownSteps.readCost(200)) : null;
          /* A wheel from the start of the history to its end. */
          await page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
            scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
            scroller.scrollTop = 0;
          });
          await page.waitForTimeout(500);
          await page.locator("[data-log-feed-scroller]").hover();
          await page.evaluate(() => {
            const state = { frames: [] as number[] };
            (window as unknown as { __frames: typeof state }).__frames = state;
            let last = performance.now();
            const tick = (now: number) => { state.frames.push(now - last); last = now; requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
          });
          for (let step = 0; step < 300; step += 1) {
            await page.mouse.wheel(0, 900);
            await page.waitForTimeout(16);
          }
          const frames = await page.evaluate(() => (window as unknown as { __frames: { frames: number[] } }).__frames.frames.slice(1));
          expect(pageErrors).toEqual([]);
          return { row, rows, reading, frames: frames.length, medianFrameMs: Math.round(median(frames) * 10) / 10, over50: frames.filter((ms) => ms > 50).length };
        } finally {
          await context.close();
        }
      };
      const runs: Awaited<ReturnType<typeof run>>[] = [];
      /* Frame times are compared where the host keeps the pane's frames
         steady. On a loaded machine (load 25-35 on 24 cores) the pane's own
         median frame swings between 16.7, 33 and 50 ms from one run to the
         next, so three runs a side measure the host there: the load average
         over the six runs decides, and the evidence says which it was. The
         reading's cost is judged either way. */
      const hostLoad = () => os.loadavg()[0]! / Math.max(1, os.cpus().length);
      const loadBefore = hostLoad();
      for (let pair = 0; pair < 3; pair += 1) { runs.push(await run(true)); runs.push(await run(false)); }
      const hostLoadPerCore = Math.max(loadBefore, hostLoad());
      const judgeFrames = hostLoadPerCore <= 0.25;
      fs.writeFileSync(path.join(OUT, "own-message-steps.json"), JSON.stringify({ hostLoadPerCore: Math.round(hostLoadPerCore * 100) / 100, framesJudged: judgeFrames, runs }, null, 2));
      const withRow = runs.filter((entry) => entry.row);
      const without = runs.filter((entry) => !entry.row);
      for (const entry of withRow) {
        expect(entry.reading!.selectorPasses).toBe(0);
        expect(entry.reading!.medianMs).toBeLessThanOrEqual(0.5);
        expect(entry.reading!.meanMs).toBeLessThanOrEqual(0.5);
      }
      /* The pane without the row is the yardstick: its own three runs differ
         from each other, and the row's runs stay inside that spread. */
      const spread = (pick: (entry: typeof runs[number]) => number) => {
        const values = without.map(pick);
        const high = Math.max(...values);
        return high + Math.max(high - Math.min(...values), high * 0.1);
      };
      if (judgeFrames) {
        expect(median(withRow.map((entry) => entry.medianFrameMs))).toBeLessThanOrEqual(spread((entry) => entry.medianFrameMs));
        expect(median(withRow.map((entry) => entry.over50 / entry.frames))).toBeLessThanOrEqual(spread((entry) => entry.over50 / entry.frames) + 0.02);
      }
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 900_000);
});

describe("attachment send refusal", () => {
  browserTest("the composer shows a localized attachment refusal and keeps the draft", async () => {
    const out = path.resolve(".artifacts/attachment-send-refusal");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const lang of ["en", "uk"] as const) {
        for (const [code, message, width] of [[403, "attach.sendAccessDenied", 390], [413, "attach.sendTooLarge", 1440]] as const) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=lifecycle&lang=${lang}`,
            { width, height: 900 }, width === 390 ? "dark" : "light", lang, "reduce", width === 390);
          try {
            const draft = page.locator("textarea");
            await draft.fill("Please inspect this image.");
            const png = fixtureRasterPng();
            await page.setInputFiles('input[type="file"]', { name: "diagram.png", mimeType: "image/png", buffer: png });
            const tile = page.locator('[data-testid="attachment-tile"][data-status="ready"]');
            await tile.waitFor();
            await page.evaluate(status => {
              const original = window.fetch;
              window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                if (String(input) !== "/api/runtime/send" || init?.method !== "POST") return original(input, init);
                const { images } = JSON.parse(String(init.body));
                document.body.dataset.sentImage = images[0]?.base64;
                return status === 403
                  ? Response.json({ error: "workspace access denied (route-target)", code: "workspace_forbidden" }, { status })
                  : Response.json({ error: "attachment request is too large", delivery: "refused" }, { status });
              }) as typeof fetch;
            }, code);
            await page.click('button[type="submit"]');
            const status = page.getByTestId("composer-status").filter({ hasText: translate(lang, message) });
            await status.waitFor({ state: "visible" });
            expect(await status.innerText()).toBe(translate(lang, message));
            expect(await page.locator("body").getAttribute("data-sent-image")).toBe(png.toString("base64"));
            expect(await draft.inputValue()).toBe("Please inspect this image.");
            expect(await tile.count()).toBe(1);
            expect(pageErrors).toEqual([]);
            if (process.env.LLV_EVIDENCE_DIR) {
              const evidence = path.join(process.env.LLV_EVIDENCE_DIR, "attachment-send-refusal");
              fs.mkdirSync(evidence, { recursive: true });
              await page.screenshot({ path: path.join(evidence, `${lang}-${code}.png`) });
            }
          } finally { await context.close(); }
        }
      }
    } finally { await browser.close(); served.stop(); }
  }, 120_000);
});

describe("delivery outcome settlement", () => {
  browserTest("plain delivery status at phone and desktop disappears after confirmation", async () => {
    const out = path.resolve(".artifacts/delivery-outcome");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const evidence: Record<string, unknown> = {};
    try {
      for (const width of [390, 1440]) for (const lang of ["uk", "en"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=delivery-settlement&lang=${lang}`, { width, height: 900 }, "dark", lang,
          "reduce", width === 390);
        const key = `${width}-${lang}`;
        try {
          const line = page.locator("[data-delivery-notice-cause]");
          await line.waitFor();
          /* The notice line speaks for a send that has ended, so an unknown
             outcome there is a check that is over: since #2545 it reads
             "Delivery unconfirmed", and "Checking delivery…" belongs to a
             delivery still in flight, which the card case below draws. */
          expect(await line.textContent()).toBe(translate(lang, "composer.deliveryCheckEnded"));
          expect(await page.locator("[data-delivery-notice-retry]").getAttribute("aria-label"))
            .toBe(translate(lang, "composer.payloadRecheck"));
          await page.locator("[data-delivery-notice-retry]").click();
          expect(await page.locator("[data-fixture-sends]").textContent()).toBe("0");
          await page.screenshot({ path: path.join(out, `unconfirmed-${key}.png`), fullPage: true });
          await page.locator("[data-confirm-delivery]").click();
          await page.waitForFunction(() => !document.querySelector("[data-runtime-receipt-stack]"));
          await page.screenshot({ path: path.join(out, `delivered-${key}.png`), fullPage: true });
          await page.locator("[data-refuse-delivery]").click();
          await line.waitFor();
          expect(await line.textContent()).toBe(translate(lang, "composer.deliveryNotDelivered"));
          await page.locator("[data-delivery-notice-retry]").click();
          expect(await page.locator("[data-fixture-sends]").textContent()).toBe("1");
          const geometry = await line.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return { width: rect.width, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth), text: element.textContent };
          });
          expect(geometry.overflowX).toBe(0);
          expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
          evidence[key] = geometry;
          await page.screenshot({ path: path.join(out, `not-delivered-${key}.png`), fullPage: true });
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence/delivery-outcome", { recursive: true });
      fs.writeFileSync("evidence/delivery-outcome/receipts.json", JSON.stringify(evidence, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  }, 120_000);
});

describe("a stalled hand-over says so on its message", () => {
  /*
   * Incident 2026-10-06: a message whose hand-over hung showed one spinner and
   * kept its reason behind a hover and a click. The fixture serves the delivery
   * queue's own record of one hung hand-over on the production poll; this
   * waits through the bound without touching the page and reads what the
   * resting row shows.
   */
  /* docs/design/delivery-progress-and-drain.md, step 8: the record each
     path leaves. `dispatching` is a hand-over in progress, `evidence-unreadable`
     what a lost admission acknowledgement and a startup continuation show,
     `awaiting-turn` an entry Codex acknowledged into its own queue, which is a
     passive wait the queue never calls a stall. */
  const REASONS = ["dispatching", "evidence-unreadable", "awaiting-turn"] as const;
  browserTest("with no hover or click, within ten seconds, at phone and desktop widths in both languages", async () => {
    const out = path.resolve(".artifacts/delivery-stalled");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const evidence: Record<string, unknown> = {};
    try {
      for (const waitReason of REASONS) for (const width of [390, 1440]) for (const lang of ["uk", "en"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=delivery-stalled&lang=${lang}&reason=${waitReason}`, { width, height: 900 }, "dark", lang,
          "reduce", width === 390);
        const key = `${waitReason}-${width}-${lang}`;
        try {
          await page.waitForSelector("[data-evidence-case=\"delivery-stalled\"] [data-outbox-entry]");
          /* Before the queue records a stall the row is a moving delivery. */
          expect(await page.locator("[data-outbox-stalled]").count()).toBe(0);
          await page.screenshot({ path: path.join(out, `moving-${key}.png`), fullPage: true });
          const reason = translate(lang, `delivery.wait.${waitReason}`);
          if (waitReason === "awaiting-turn") {
            /* Past the stall bound, the passive wait still reads as moving. */
            await page.waitForTimeout(6_500);
            const resting = await page.evaluate(() => ({
              stalledLines: document.querySelectorAll("[data-outbox-stalled]").length,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            }));
            await page.screenshot({ path: path.join(out, `resting-${key}.png`), fullPage: true });
            expect(pageErrors).toEqual([]);
            expect(resting).toEqual({ stalledLines: 0, overflowX: 0 });
            evidence[key] = { ...resting, stalled: false };
            continue;
          }
          const line = page.locator("[data-outbox-stalled-status]");
          await line.waitFor({ state: "visible", timeout: 10_000 });
          const reading = await line.evaluate((element, reasonText) => {
            const rect = element.getBoundingClientRect();
            const fixture = document.querySelector<HTMLElement>("[data-fixture-started]")!;
            return {
              elapsedMs: Date.now() - Number(fixture.dataset.fixtureStarted),
              text: element.textContent ?? "",
              stalledLines: document.querySelectorAll("[data-outbox-stalled]").length,
              openDetails: document.querySelectorAll("[data-outbox-detail]").length,
              /* How many times the page shows the reason to a sighted reader. */
              reasonShown: document.body.innerText.split(reasonText).length - 1,
              left: rect.left, right: rect.right, height: rect.height,
              scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
              viewportWidth: innerWidth,
              spinner: Boolean(document.querySelector("[data-outbox-entry] .animate-spin")),
            };
          }, reason);
          await page.screenshot({ path: path.join(out, `stalled-${key}.png`), fullPage: true });
          expect(pageErrors).toEqual([]);
          expect(reading.elapsedMs).toBeLessThanOrEqual(10_000);
          expect(reading.text).toContain(reason);
          expect(reading.text.startsWith(translate(lang, "delivery.stalled.status", { duration: "", reason: "" }).slice(0, 8))).toBe(true);
          expect(reading.stalledLines).toBe(1);
          expect(reading.openDetails).toBe(0);
          expect(reading.reasonShown).toBe(1);
          expect(reading.overflowX).toBe(0);
          expect(reading.scrollWidth).toBeLessThanOrEqual(reading.clientWidth);
          expect(reading.left).toBeGreaterThanOrEqual(0);
          expect(reading.right).toBeLessThanOrEqual(reading.viewportWidth);
          evidence[key] = { ...reading, elapsedMs: undefined, withinTenSeconds: true };
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence/delivery-stalled", { recursive: true });
      fs.writeFileSync("evidence/delivery-stalled/status.json", JSON.stringify(evidence, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  }, 600_000);
});

describe("delivery check card", () => {
  /*
   * The card for a delivery whose fate is unconfirmed, above the production
   * composer: an English handoff relayed by another project's orchestrator.
   * Three states and widths, both languages, both schemes. `LLV_DELIVERY_CARD_SIDE=before`
   * runs the same case over a checkout that still draws the earlier card and
   * records its geometry under `before`; the default records `after` and gates
   * it. Geometry goes to `evidence/delivery-check-card/card.json`; frames to
   * `.artifacts/delivery-check-card/`, which is not committed.
   */
  const side = process.env.LLV_DELIVERY_CARD_SIDE === "before" ? "before" : "after";
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
    { name: "pane-1000", width: 1000, height: 800, touch: false },
    { name: "phone-390", width: 390, height: 844, touch: true },
  ] as const;

  browserTest("the card is compact, says its status once and stays clear of the composer", async () => {
    const out = path.resolve(".artifacts/delivery-check-card");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserProcess = browserServer.process();
    const browserPid = browserProcess.pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const state of ["failed", "uncertain", "delivering"] as const) for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=delivery-check-card&lang=${lang}&state=${state}`, { width: viewport.width, height: viewport.height },
          scheme, lang, "reduce", viewport.touch);
        const key = state === "failed" ? `${viewport.name}-${lang}-${scheme}` : `${state}-${viewport.name}-${lang}-${scheme}`;
        try {
          const status = translate(lang, side === "before" || state !== "failed" ? "composer.deliveryChecking" : "composer.deliveryCheckEnded");
          await page.locator("[data-runtime-receipt-stack] > summary").click();
          await page.locator("[data-receipt-discard]").waitFor();
          const read = () => page.evaluate((statusText) => {
            const box = (element: Element) => { const r = element.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, width: r.width }; };
            const stack = document.querySelector("[data-runtime-receipt-stack]")!;
            const details = document.querySelector("[data-runtime-receipt-details]")!;
            const card = details.firstElementChild as HTMLElement;
            const message = card.querySelector("[data-receipt-message]") as HTMLElement;
            const messageStyle = getComputedStyle(message);
            const buttons = [...card.querySelectorAll("[data-receipt-uncertain-retry], [data-receipt-discard]")].map(box);
            const detail = card.querySelector("[data-receipt-uncertain-why]") as HTMLElement;
            const detailStyle = getComputedStyle(detail);
            const field = document.querySelector("textarea")!;
            /* Elements whose own text is the status and that take up room. */
            const statusShown = [...stack.querySelectorAll("*")].filter((node) =>
              node.children.length === 0 && node.textContent?.trim() === statusText
              && (node as HTMLElement).getBoundingClientRect().width > 1).length;
            const cardStyle = getComputedStyle(card);
            const children = [...card.children].filter((child) => getComputedStyle(child).position !== "absolute");
            const used = children.reduce((sum, child) => sum + child.getBoundingClientRect().height, 0)
              + parseFloat(cardStyle.rowGap || "0") * Math.max(0, children.length - 1)
              + parseFloat(cardStyle.paddingTop) + parseFloat(cardStyle.paddingBottom);
            return {
              stack: box(stack), card: box(card), field: box(field),
              messageAlign: messageStyle.textAlign,
              messageWidth: Math.round(message.getBoundingClientRect().width),
              messageLines: Math.round(message.getBoundingClientRect().height / parseFloat(messageStyle.lineHeight)),
              buttonHeights: buttons.map((button) => Math.round(button.height)),
              statusShown,
              detailText: detail.textContent?.trim(),
              detailLines: Math.round(detail.getBoundingClientRect().height / parseFloat(detailStyle.lineHeight)),
              detailFullyVisible: detail.scrollHeight <= detail.clientHeight + 1 && detail.scrollWidth <= detail.clientWidth + 1,
              discardDisabled: (card.querySelector("[data-receipt-discard]") as HTMLButtonElement).disabled,
              boilerplateShown: card.textContent!.includes("carries no operator authority"),
              /* Column cards only: room the card holds beyond its own rows. */
              cardSlack: cardStyle.flexDirection === "column" ? Math.round(card.getBoundingClientRect().height - used) : null,
              detailsScrolls: details.scrollHeight > details.clientHeight + 1,
              /* Both controls are inside the part of the list that is drawn. */
              controlsInView: buttons.every((button) => button.bottom <= details.getBoundingClientRect().bottom + 0.5
                && button.top >= details.getBoundingClientRect().top - 0.5),
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          }, status);
          const reading = await read();
          readings[key] = reading;
          await page.screenshot({ path: path.join(out, `${side}-${key}.png`), fullPage: true });
          expect(pageErrors).toEqual([]);
          expect(reading.overflowX).toBe(0);
          if (side === "after") {
            expect(reading.statusShown).toBe(1);
            expect(["left", "start"]).toContain(reading.messageAlign);
            expect(reading.messageLines).toBeLessThanOrEqual(2);
            expect(reading.boilerplateShown).toBe(false);
            expect(reading.cardSlack).toBeLessThanOrEqual(1);
            expect(reading.detailsScrolls).toBe(false);
            expect(reading.controlsInView).toBe(true);
            expect(reading.discardDisabled).toBe(state === "delivering");
            expect(reading.detailFullyVisible).toBe(true);
            expect(reading.detailText).toBe(translate(lang, state === "delivering"
              ? "composer.deliveryDiscardHandover" : state === "failed"
                ? "composer.deliveryCheckEndedDetail" : "composer.deliveryCheckingDetail"));
            if (viewport.touch) {
              if (state === "failed") expect(reading.card.height).toBeLessThanOrEqual(144);
              expect(reading.detailLines).toBeLessThanOrEqual(2);
            }
            /* The settled chips' size: a caption-height pill with a mouse, the
               44px touch target on a phone. */
            for (const height of reading.buttonHeights) {
              if (viewport.touch) expect(height).toBe(44);
              else expect(height).toBe(23);
            }
            /* Nothing of the card reaches the field under it. */
            expect(reading.stack.bottom).toBeLessThanOrEqual(reading.field.top);
            expect(await page.locator("[data-receipt-relay-label]").textContent())
              .toBe(translate(lang, "composer.relayLabel", { project: "Atlas" }));
            /* Expanding shows the whole handoff and still clears the field. */
            await page.locator("[data-receipt-message-toggle]").click();
            const expanded = await read();
            expect(expanded.messageLines).toBeGreaterThan(2);
            expect(expanded.controlsInView).toBe(true);
            expect(expanded.stack.bottom).toBeLessThanOrEqual(expanded.field.top);
            expect(expanded.overflowX).toBe(0);
            await page.screenshot({ path: path.join(out, `${side}-${key}-expanded.png`), fullPage: true });
            await page.locator("[data-receipt-message-toggle]").click();
            await page.locator("[data-receipt-uncertain-retry]").click();
            expect(await page.locator("[data-fixture-retries]").textContent()).toBe("1");
            if (state !== "delivering") {
              await page.locator("[data-receipt-discard]").click();
              await page.waitForFunction(() => !document.querySelector("[data-runtime-receipt-stack]"));
            }
          }
        } finally { await context.close(); }
      }
      const file = "evidence/delivery-check-card/card.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
      fs.writeFileSync(file, JSON.stringify({ ...recorded, [side]: readings }, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`delivery check card: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 300_000);
});

describe("a consumed queued send leaves the composer by its own id", () => {
  /*
   * The `consumed-delivery` fixture: the production composer bar with Codex's
   * queue panel (the production projection of journal-shaped entries) and the
   * receipt list over two unconfirmed sends with the same words, plus an unsent
   * draft with a staged image. The list waits behind the undelivered chip in
   * the pane's own slot, and the chip opens it. «Prove» lands the canonical
   * proof for one id. Afterwards that id has no queue row, no hint and no card
   * and the chip counts one less, the other unconfirmed send keeps its card and
   * status, the same-text message Codex still holds keeps its row, and the
   * draft and its image are untouched. The composer's box keeps the pane's
   * bound, so the transcript keeps its floor. Readings go
   * to `evidence/consumed-delivery/frames.json`; frames to
   * `.artifacts/consumed-delivery/`, which is not committed.
   */
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
    { name: "pane-900", width: 900, height: 800, touch: false },
    { name: "phone-390", width: 390, height: 844, touch: true },
  ] as const;

  browserTest("before and after the proof, at 1440, 900 and 390 px, en and uk, light and dark", async () => {
    const out = path.resolve(".artifacts/consumed-delivery");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const readings: Record<string, unknown> = {};
    try {
      for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=consumed-delivery&lang=${lang}`,
          { width: viewport.width, height: viewport.height }, scheme, lang, "reduce", viewport.touch);
        const key = `${viewport.name}-${lang}-${scheme}`;
        try {
          await page.locator('[data-testid="native-queue-panel"]').waitFor();
          await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
          await page.evaluate(() => document.fonts.ready);
          const read = () => page.evaluate(() => {
            /* Whole text: every text range of a shown element sits inside the
               window and inside each ancestor that clips. */
            const whole = (element: Element) => {
              const range = document.createRange(); range.selectNodeContents(element);
              const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
              const clips: DOMRect[] = [];
              for (let node = element.parentElement; node; node = node.parentElement) {
                const style = getComputedStyle(node);
                if (style.overflowX !== "visible" || style.overflowY !== "visible") clips.push(node.getBoundingClientRect());
              }
              return rects.length > 0 && rects.every((rect) => rect.left >= -0.5 && rect.right <= innerWidth + 0.5
                && rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5
                && clips.every((clip) => rect.top >= clip.top - 0.5 && rect.bottom <= clip.bottom + 0.5
                  && rect.left >= clip.left - 0.5 && rect.right <= clip.right + 0.5));
            };
            /* A control's whole box: inside the window and inside every
               ancestor that clips, which a label-only reading would not see. */
            const boxWhole = (element: Element) => {
              const rect = element.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) return false;
              if (rect.left < -0.5 || rect.right > innerWidth + 0.5 || rect.top < -0.5 || rect.bottom > innerHeight + 0.5) return false;
              for (let node = element.parentElement; node; node = node.parentElement) {
                const style = getComputedStyle(node);
                if (style.overflowX === "visible" && style.overflowY === "visible") continue;
                const clip = node.getBoundingClientRect();
                if (rect.top < clip.top - 0.5 || rect.bottom > clip.bottom + 0.5 || rect.left < clip.left - 0.5 || rect.right > clip.right + 0.5) return false;
              }
              return true;
            };
            /* The open list's first card: its status drawn as visible text, its
               "why" sentence and every control whole inside the list, the
               region and the composer's box. */
            const firstCard = document.querySelector("[data-runtime-receipt-stack][open] [data-delivery-check-card]");
            const first = firstCard ? (() => {
              const status = firstCard.querySelector('[role="status"]')!;
              const why = firstCard.querySelector("[data-receipt-uncertain-why]")!;
              /* The sentence below the controls may sit past the list's edge
                 when the box has no more room; it must then be reachable by
                 the list's own scroll. Scrolled to, read, and put back. */
              const saved = [...document.querySelectorAll<HTMLElement>("*")].filter((node) => node.scrollHeight > node.clientHeight).map((node) => [node, node.scrollTop] as const);
              why.scrollIntoView({ block: "nearest" });
              const whyReachable = whole(why);
              for (const [node, top] of saved) node.scrollTop = top;
              /* The list's closing fade never lies over the first card's own
                 text: no text range of the card's status, message or sentence
                 meets it. */
              const fade = document.querySelector("[data-receipt-more-below]")?.getBoundingClientRect() ?? null;
              const textBoxes = [...firstCard.querySelectorAll('[role="status"], [data-receipt-message], [data-receipt-uncertain-why]')].flatMap((node) => {
                const range = document.createRange(); range.selectNodeContents(node);
                return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
              });
              const fadeOverText = fade ? textBoxes.some((rect) => Math.min(rect.right, fade.right) - Math.max(rect.left, fade.left) > 0.5
                && Math.min(rect.bottom, fade.bottom) - Math.max(rect.top, fade.top) > 0.5) : false;
              return {
                whyReachable,
                fadeOverText,
                operation: firstCard.getAttribute("data-operation"),
                status: status.textContent?.trim() ?? "",
                statusDrawn: !status.classList.contains("sr-only") && whole(status),
                whyWhole: whole(why),
                controls: [...firstCard.querySelectorAll("button")].map((button) => ({ label: button.textContent?.trim() ?? "", whole: boxWhole(button) && whole(button) })),
              };
            })() : null;
            /* The region's other surfaces beside the open list: the queue panel
               keeps its header line and the staged tile its whole box with its
               remove button, and no surface is painted over a neighbour. */
            const queuePanel = document.querySelector<HTMLElement>('[data-testid="native-queue-panel"]');
            const queueHeader = queuePanel?.querySelector<HTMLElement>(":scope > header") ?? null;
            const tile = document.querySelector<HTMLElement>('[data-testid="attachment-tile"]');
            const tileRemove = tile?.querySelector<HTMLElement>("button") ?? null;
            const regionKids = [...(document.querySelector('[data-testid="composer-accessories"]')?.children ?? [])]
              .filter((kid) => kid.getClientRects().length > 0).map((kid) => kid.getBoundingClientRect());
            const overlaps = regionKids.some((a, i) => regionKids.slice(i + 1).some((b) =>
              Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5));
            /* Whole where it stands, or whole once the region is scrolled to it
               (the region is the scroller of what exceeds the box); scrolled
               to, read, and put back. */
            const reachable = (element: Element | null) => {
              if (!element) return null;
              const saved = [...document.querySelectorAll<HTMLElement>("*")].filter((node) => node.scrollHeight > node.clientHeight).map((node) => [node, node.scrollTop] as const);
              element.scrollIntoView({ block: "nearest" });
              const result = boxWhole(element) && whole(element);
              for (const [node, top] of saved) node.scrollTop = top;
              return result;
            };
            const panels = {
              queueHeight: queuePanel ? Math.round(queuePanel.getBoundingClientRect().height * 10) / 10 : null,
              queueHeaderPlaced: queueHeader ? boxWhole(queueHeader) && whole(queueHeader) : null,
              queueHeaderReachable: reachable(queueHeader),
              tileWhole: tile ? boxWhole(tile) : null,
              tileReachable: reachable(tile),
              tileRemoveReachable: reachable(tileRemove),
              tileHeight: tile ? Math.round(tile.getBoundingClientRect().height * 10) / 10 : null,
              /* Every control of the queue's rows lies inside the panel's own
                 clip box, so a squeezed panel never cuts across them. */
              queueControlsWhole: (() => {
                const firstRow = queuePanel?.querySelector('[data-testid="native-queue-row"]');
                if (!queuePanel || !firstRow) return null;
                const panel = queuePanel.getBoundingClientRect();
                return [...firstRow.querySelectorAll("button")].every((button) => {
                  const box = button.getBoundingClientRect();
                  return box.top >= panel.top - 0.5 && box.bottom <= panel.bottom + 0.5;
                });
              })(),
              overlaps,
              /* The region's own overflow, and whether the open list's closing
                 frame (its bottom border) is drawn inside the region and the
                 window rather than past the region's clip edge. */
              regionOverflow: (() => {
                const region = document.querySelector<HTMLElement>('[data-testid="composer-accessories"]');
                return region ? region.scrollHeight - region.clientHeight : null;
              })(),
              listFrameInRegion: (() => {
                const region = document.querySelector<HTMLElement>('[data-testid="composer-accessories"]');
                const stack = document.querySelector<HTMLElement>("[data-runtime-receipt-stack][open]");
                if (!region || !stack) return null;
                const clip = region.getBoundingClientRect(); const frame = stack.getBoundingClientRect();
                return frame.bottom <= clip.bottom + 0.5 && frame.bottom <= innerHeight + 0.5 && frame.top >= clip.top - 0.5;
              })(),
              geometry: (() => {
                const region = document.querySelector<HTMLElement>('[data-testid="composer-accessories"]');
                const rr = region?.getBoundingClientRect();
                const hr = queueHeader?.getBoundingClientRect();
                const holder = document.querySelector<HTMLElement>('[data-testid="composer-receipts"]');
                const kids = [...(region?.children ?? [])].filter((kid) => kid.getClientRects().length > 0)
                  .map((kid) => `${kid.getAttribute("data-testid") ?? kid.tagName.toLowerCase()} ${kid.getBoundingClientRect().height.toFixed(1)}`).join(", ");
                return rr ? `region ${rr.top.toFixed(1)}-${rr.bottom.toFixed(1)} scroll ${region!.scrollTop}/${region!.scrollHeight - region!.clientHeight}; header ${hr ? `${hr.top.toFixed(1)}-${hr.bottom.toFixed(1)}` : "-"}; list floor ${holder?.style.minHeight || "-"}; kids ${kids}` : "no region";
              })(),
            };
            const rows = [...document.querySelectorAll('[data-testid="native-queue-row"]')];
            const cards = [...document.querySelectorAll("[data-delivery-check-card]")];
            const notice = document.querySelector('[data-testid="native-queue-notice"]');
            const chip = document.querySelector<HTMLElement>("[data-receipts-chip]");
            const chipShown = Boolean(chip && chip.getClientRects().length > 0);
            return {
              chip: chipShown ? chip!.innerText.trim() : null,
              chipAria: chip?.getAttribute("aria-label") ?? null,
              chipWhole: !chipShown || whole(chip!),
              /* The open list's own header carries the chip's words where the
                 chip's line is hidden. */
              headerCount: (() => {
                const node = document.querySelector<HTMLElement>("[data-receipts-header-count]");
                return node && node.getClientRects().length > 0 ? { text: node.textContent?.trim() ?? "", whole: whole(node) } : null;
              })(),
              first,
              panels,
              active: document.activeElement?.closest("[data-runtime-receipt-stack]") ? "list" : document.activeElement?.hasAttribute("data-receipts-chip") ? "chip" : document.activeElement?.tagName.toLowerCase() ?? null,
              listOpen: (document.querySelector("[data-runtime-receipt-stack]") as HTMLDetailsElement | null)?.open ?? false,
              listShown: (document.querySelector('[data-testid="composer-receipts"]')?.getClientRects().length ?? 0) > 0,
              /* The composer's box against the column it shares with the
                 transcript, and the transcript's own words. */
              box: (() => {
                const column = document.querySelector<HTMLElement>("[data-evidence-case=consumed-delivery]")!;
                const style = getComputedStyle(column);
                const content = column.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
                const form = column.querySelector("form")!.getBoundingClientRect();
                return { height: Math.round(form.height), share: Math.round(form.height / content * 1000) / 1000 };
              })(),
              transcriptWhole: whole(document.querySelector("[data-evidence-transcript] > div")!),
              images: document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length,
              rows: rows.map((row) => row.getAttribute("data-entry")),
              rowsWhole: rows.every((row) => whole(row.querySelector("p") ?? row)),
              notice: notice?.textContent?.trim() ?? null,
              count: document.querySelector('[data-testid="native-queue-count"]')?.textContent?.trim() ?? null,
              cards: cards.map((card) => card.getAttribute("data-operation")),
              cardText: cards.map((card) => card.textContent ?? ""),
              cardsWhole: cards.every((card) => [...card.querySelectorAll("[data-receipt-message], [data-receipt-uncertain-why]")].every(whole)),
              notices: [...document.querySelectorAll("[data-delivery-notice] [data-delivery-notice-cause]")].map((line) => line.textContent?.trim()),
              draft: document.querySelector("textarea")?.value ?? null,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          });
          /* The chip in the composer's own row opens the list behind it; the
             list's header closes it again, as the pane does. */
          const openList = async () => {
            await page.locator("[data-receipts-chip]").click();
            await page.waitForFunction(() => (document.querySelector("[data-runtime-receipt-stack]") as HTMLDetailsElement | null)?.open === true);
            /* A phone hides the chip's line, so focus has to be in the list. */
            if (viewport.touch) await page.waitForFunction(() => Boolean(document.activeElement?.closest("[data-runtime-receipt-stack]")));
            /* The list reports the height its first card needs after its own
               layout; the composer applies it a frame later. Read the settled
               state, as a person sees it. */
            await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          };
          const closeList = async () => {
            await page.locator("[data-runtime-receipt-stack] > summary").click();
            /* Closed once the chip is drawn again: a phone hides its status
               line while the list is open. */
            await page.waitForFunction(() => (document.querySelector("[data-runtime-receipt-stack]") as HTMLDetailsElement | null)?.open === false
              && (document.querySelector("[data-receipts-chip]")?.getClientRects().length ?? 0) > 0);
            if (viewport.touch) await page.waitForFunction(() => document.activeElement?.hasAttribute("data-receipts-chip") === true);
          };
          const beforeRest = await read();
          await page.screenshot({ path: path.join(out, `before-rest-${key}.png`), fullPage: true });
          await openList();
          const before = await read();
          await page.screenshot({ path: path.join(out, `before-${key}.png`), fullPage: true });
          await closeList();
          await page.evaluate(() => (document.querySelector("[data-prove-consumed]") as HTMLButtonElement).click());
          await page.waitForFunction(() => document.querySelector("[data-evidence-case=consumed-delivery]")?.hasAttribute("data-proven")
            && document.querySelector<HTMLElement>('[data-testid="composer-receipts"]')?.hidden === true);
          const afterRest = await read();
          await page.screenshot({ path: path.join(out, `after-rest-${key}.png`), fullPage: true });
          await openList();
          const after = await read();
          await page.screenshot({ path: path.join(out, `after-${key}.png`), fullPage: true });
          /* Send pressed with the picture staged: the refusal line is drawn
             whole below the field, the list's first card stays whole beside it,
             and the draft and the picture are kept. */
          await page.locator("button[type=submit]").click();
          await page.waitForSelector('[data-testid="composer-status"]');
          const refused = await page.evaluate(() => {
            const line = document.querySelector<HTMLElement>('[data-testid="composer-status"]')!;
            const form = document.querySelector("form")!;
            const range = document.createRange(); range.selectNodeContents(line);
            const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
            const formRect = form.getBoundingClientRect();
            return {
              text: line.textContent?.trim() ?? "",
              /* Every text range inside the window and the form's own box, and
                 the line unscrolled (it may scroll in its own cap otherwise). */
              whole: rects.length > 0 && rects.every((rect) => rect.top >= formRect.top - 0.5 && rect.bottom <= formRect.bottom + 0.5
                && rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5 && rect.left >= -0.5 && rect.right <= innerWidth + 0.5),
              clientHeight: line.clientHeight, scrollHeight: line.scrollHeight,
              draft: document.querySelector("textarea")?.value ?? null,
              images: document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length,
            };
          });
          await page.screenshot({ path: path.join(out, `refusal-${key}.png`), fullPage: true });
          await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          const refusedList = await read();
          readings[key] = { beforeRest, before, afterRest, after, refused, refusedList };
          expect(pageErrors).toEqual([]);
          /* At rest the list waits behind the chip, which counts the sends
             whose fate is open: two before the proof, one after it. */
          for (const [rest, count] of [[beforeRest, 2], [afterRest, 1]] as const) {
            expect(rest.listOpen).toBe(false);
            expect(rest.listShown).toBe(false);
            /* Both counted sends have an unknown fate, so the yellow chip says
               «Unconfirmed», never «Not delivered». */
            expect(rest.chipAria).toBe(translate(lang, "runtime.receipt.chipUnconfirmedAria", { count }));
            expect(rest.chip).not.toBeNull();
            expect([translate(lang, "runtime.receipt.chipUnconfirmed", { count }), String(count)]).toContain(rest.chip ?? "");
            expect(rest.chipWhole).toBe(true);
            expect(rest.images).toBe(1);
            expect(rest.draft).toBe("an unsent draft");
          }
          /* The transcript keeps its floor (2026-10-11): the composer's box
             takes at most 40% of the column, a phone's at most 38dvh, and the
             transcript stays readable in every state. */
          for (const state of [beforeRest, before, afterRest, after]) {
            if (viewport.touch) expect(state.box.height).toBeLessThanOrEqual(Math.min(0.38 * viewport.height, 320) + 0.5);
            else expect(state.box.share).toBeLessThanOrEqual(0.401);
            expect(state.transcriptWhole).toBe(true);
          }
          expect(before.listOpen).toBe(true);
          expect(after.listOpen).toBe(true);
          /* Opening the list guarantees the first card's status and every
             control, whole inside the bounded list, at every viewport and in
             both phases; the card leads with them, and its message and "why"
             sentence below scroll inside the list when the box has no more
             room (whole in place on the desktop, and reachable by that scroll
             at every viewport). */
          for (const state of [before, after]) {
            expect(state.first?.status).toBe(translate(lang, "composer.deliveryCheckEnded"));
            expect(state.first?.statusDrawn).toBe(true);
            /* The closing fade sits on what follows the first card, never on
               the card's own sentence. */
            expect({ key, fadeOverText: state.first?.fadeOverText }).toEqual({ key, fadeOverText: false });
            if (!viewport.touch) expect({ key, whyWhole: state.first?.whyWhole }).toEqual({ key, whyWhole: true });
            expect({ key, whyReachable: state.first?.whyReachable }).toEqual({ key, whyReachable: true });
            expect(state.first?.controls.length).toBeGreaterThanOrEqual(2);
            expect(state.first?.controls.filter((control) => !control.whole)).toEqual([]);
          }
          /* A phone hides the chip's line while the list is open: focus is in
             the list then and back on the chip once it closes, and the list's
             own header says what the list is and how many sends it holds. */
          if (viewport.touch) {
            expect(before.active).toBe("list");
            expect(afterRest.active).toBe("chip");
            for (const [state, count] of [[before, 2], [after, 1]] as const) {
              expect({ key, header: state.headerCount }).toEqual({ key, header: { text: translate(lang, "runtime.receipt.chipUnconfirmed", { count }), whole: true } });
            }
          } else {
            expect(before.headerCount).toBeNull();
          }
          /* The refusal: named routes, whole below the field, nothing lost. */
          expect(refused.text).toBe(translate(lang, viewport.touch ? "composer.context.imagesBlockedQueueTouch" : "composer.context.imagesBlockedQueue", {
            toggle: translate(lang, "composer.context.toggle"), queue: translate(lang, "queue.queueMessage"), menu: translate(lang, "composer.sendMenuTitle") }));
          /* A touch screen has no keyboard shortcut to name. */
          if (viewport.touch) expect(refused.text).not.toContain("Alt+Enter");
          expect(refused.whole).toBe(true);
          expect(refused.scrollHeight).toBeLessThanOrEqual(refused.clientHeight + 1);
          expect(refused.draft).toBe("an unsent draft");
          expect(refused.images).toBe(1);
          /* The refusal takes room from the region's other surfaces, never from
             the open list's first card. */
          expect(refusedList.first?.statusDrawn).toBe(true);
          expect(refusedList.first?.controls.filter((control) => !control.whole)).toEqual([]);
          expect(refusedList.transcriptWhole).toBe(true);
          /* On the desktop the queue panel yields to the refusal line only in
             whole units: its header line always, and at 1440 its first row's
             controls too. */
          if (!viewport.touch) {
            expect({ key, queueHeaderPlaced: refusedList.panels.queueHeaderPlaced }).toEqual({ key, queueHeaderPlaced: true });
            if (viewport.width >= 1440) expect({ key, queueControlsWhole: refusedList.panels.queueControlsWhole }).toEqual({ key, queueControlsWhole: true });
          }
          /* The phone's refusal is the two lines its touch wording allows, so
             the staged picture and its remove button stay whole beside the
             open list's first card. */
          if (viewport.touch) {
            expect({ key, tileWhole: refusedList.panels.tileWhole }).toEqual({ key, tileWhole: true });
            expect(refused.clientHeight).toBeLessThanOrEqual(31);
          }
          /* Beside the open list, in the list-open and refused states alike:
             the queue panel keeps its header line (a floor, never collapsed
             to an empty bar), the staged picture's tile and its remove button
             are whole, and no surface of the region is painted over another. */
          const panelFaults = ([["before", before], ["after", after], ["refused", refusedList]] as const).flatMap(([phase, state]) =>
            /* The desktop's remove chip appears on hover only; the phone's is always drawn. */
            (viewport.touch ? ["queueHeaderReachable", "tileReachable", "tileRemoveReachable"] as const : ["tileReachable"] as const).filter((field) => state.panels[field] !== true)
              .map((field) => `${key} ${phase}: ${field} ${String(state.panels[field])} (queue ${state.panels.queueHeight} px; ${state.panels.geometry})`)
              /* Yielding is bounded on the phone, whose box is the 38dvh cap: the
                 panels keep a box of their own, the header line and the whole
                 row of tiles, never an empty bar. The desktop pane keeps the
                 equal shares its card text is gated on. */
              .concat(viewport.touch && (state.panels.queueHeight ?? 99) < 26 ? [`${key} ${phase}: the queue panel is only ${state.panels.queueHeight} px`] : [])
              .concat((state.panels.tileHeight ?? 99) < (viewport.touch ? 47.5 : 39.5) ? [`${key} ${phase}: the staged tile is only ${state.panels.tileHeight} px`] : [])
              .concat(state.panels.overlaps ? [`${key} ${phase}: a surface is painted over a neighbour`] : []));
          expect(panelFaults).toEqual([]);
          /* On the phone the open list's three floors fit its region: nothing
             scrolls in the region, the list's closing frame is drawn inside it
             (the first card is cut by that frame, never by the region's edge,
             under its Retry and Discard); its message and sentence stay
             reachable by the list's own scroll, asserted above. */
          if (viewport.touch) for (const [phase, state] of [["before", before], ["after", after], ["refused", refusedList]] as const) {
            expect({ key, phase, regionOverflow: state.panels.regionOverflow }).toEqual({ key, phase, regionOverflow: 0 });
            expect({ key, phase, listFrameInRegion: state.panels.listFrameInRegion }).toEqual({ key, phase, listFrameInRegion: true });
            /* The queue panel's header and the staged tile sit whole where they
               stand, not only after the region is scrolled to them. */
            expect({ key, phase, queueHeaderPlaced: state.panels.queueHeaderPlaced }).toEqual({ key, phase, queueHeaderPlaced: true });
            expect({ key, phase, tileWhole: state.panels.tileWhole }).toEqual({ key, phase, tileWhole: true });
          }
          expect(before.images).toBe(1);
          expect(after.images).toBe(1);
          expect(before.rows).toEqual(["held-same-text", "consumed-tick"]);
          expect(before.notice).toBe(translate(lang, "queue.noticePending", { count: 1 }));
          expect([...before.cards].sort()).toEqual(["consumed-tick", "unknown-send"]);
          expect(after.rows).toEqual(["held-same-text"]);
          expect(after.notice).toBeNull();
          expect(after.count).toBe(translate(lang, "queue.count", { count: 1 }));
          expect(after.cards).toEqual(["unknown-send"]);
          expect(after.cardText[0]).toContain(translate(lang, "composer.deliveryCheckEnded"));
          expect(after.draft).toBe("an unsent draft");
          expect(before.draft).toBe("an unsent draft");
          /* Before the proof the queue and the list hold more than their
             share and scroll inside it, which is the panels' own behaviour and
             is recorded, not gated. On a phone the box's 38dvh bound keeps
             that true after the proof as well, so there it is recorded too;
             on the desktop the state the proof leaves is whole. */
          expect(before.overflowX).toBe(0);
          expect(after.overflowX).toBe(0);
          if (!viewport.touch) {
            expect(afterRest.rowsWhole).toBe(true);
            expect({ key, cardsWhole: after.cardsWhole }).toEqual({ key, cardsWhole: true });
          }
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence/consumed-delivery", { recursive: true });
      fs.writeFileSync("evidence/consumed-delivery/frames.json", JSON.stringify({ driver: "src/components/conversation/conversationWindow.browser.test.tsx", readings }, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  }, 300_000);
});

describe("the runtime pill names the model the conversation runs on", () => {
  /*
   * The production pill over the production composer, for a Codex stage launched
   * on Luna before the board scanned it, a conversation with no known model, a
   * model the catalogue does not list and four Claude cases, at the desktop
   * width, one between it and the phone, and the phone width, both languages,
   * both schemes. `LLV_MODEL_FACE_SIDE=before`
   * runs the same case over a checkout that still falls back to the engine
   * default and records what it drew under `before`; the default records
   * `after` and gates it. Frames go to `.artifacts/runtime-model-face/`, which
   * is not committed.
   */
  const side = process.env.LLV_MODEL_FACE_SIDE === "before" ? "before" : "after";
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
    { name: "desktop-900", width: 900, height: 800, touch: false },
    { name: "phone-390", width: 390, height: 844, touch: true },
  ] as const;
  const FILES = {
    luna: { face: "6-Luna", never: ["Sol"] },
    unknown: { face: null, never: ["Sol", "Opus"] },
    unlisted: { face: "gpt-5.5", never: ["Sol"] },
    sonnet: { face: "Sonnet 5.5", never: ["Opus"] },
    "claude-unreported": { face: null, never: ["Opus", "Sonnet"] },
    "opus-old": { face: "Opus 4.1", never: ["Opus 5.5"] },
    /* The transcript's `fable-5-1` is the catalogue's Fable 5.1 row: named, and its tiers stay open. */
    fable: { face: "Fable 5.1", never: ["Opus", "Sonnet", "Fable 5.2"] },
    fable52: { face: "Fable 5.2", never: ["Opus", "Sonnet", "Fable 5.1"] },
  } as const;

  browserTest("the face names the observed or requested model, or none, and never the engine default", async () => {
    const out = path.resolve(".artifacts/runtime-model-face");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserPid = browserServer.process().pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const [name, expected] of Object.entries(FILES)) for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=runtime-model-face&lang=${lang}&file=${name}`, { width: viewport.width, height: viewport.height },
          scheme, lang, "reduce", viewport.touch);
        const key = `${name}-${viewport.name}-${lang}-${scheme}`;
        try {
          const pill = page.locator("[data-runtime-pill]");
          await pill.waitFor();
          const reading = await pill.evaluate((element) => {
            const range = document.createRange();
            const text = element.querySelector("span.truncate") ?? element;
            range.selectNodeContents(text);
            const drawn = range.getBoundingClientRect();
            const box = element.getBoundingClientRect();
            return {
              text: element.textContent?.trim() ?? "",
              label: element.getAttribute("aria-label") ?? "",
              whole: (text as HTMLElement).scrollWidth <= (text as HTMLElement).clientWidth + 1,
              inView: box.left >= 0 && box.right <= innerWidth,
              drawnWithinBox: drawn.right <= box.right + 0.5,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          });
          readings[key] = reading;
          await page.screenshot({ path: path.join(out, `${side}-${key}.png`) });
          await pill.click();
          await page.locator("[data-runtime-popover], [data-runtime-sheet]").first().waitFor();
          const opened = await page.evaluate(() => {
            /* A line as text ranges see it: whole on one measured box, inside the window and inside every clipping ancestor. */
            const measure = (element: Element | null) => {
              if (!element) return null;
              const range = document.createRange();
              range.selectNodeContents(element);
              const rects = [...range.getClientRects()];
              const left = Math.min(...rects.map((r) => r.left)), right = Math.max(...rects.map((r) => r.right));
              const top = Math.min(...rects.map((r) => r.top)), bottom = Math.max(...rects.map((r) => r.bottom));
              let clipped = false;
              for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
                const style = getComputedStyle(ancestor);
                if (style.overflowX === "visible" && style.overflowY === "visible") continue;
                const box = ancestor.getBoundingClientRect();
                if (left < box.left - 0.5 || right > box.right + 0.5 || top < box.top - 0.5 || bottom > box.bottom + 0.5) clipped = true;
              }
              return {
                text: element.textContent?.trim() ?? "", lines: new Set(rects.map((r) => Math.round(r.top))).size,
                inView: left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight, clipped,
              };
            };
            return {
              disabledTiers: [...document.querySelectorAll('[data-runtime-row="tier"], [data-runtime-sheet] button[disabled]')].filter((row) => row.hasAttribute("disabled")).length,
              hold: measure(document.querySelector("[data-runtime-hold]")),
              summary: measure(document.querySelector("[data-mobile2-next-message]")),
            };
          });
          readings[`${key}-open`] = opened;
          await page.screenshot({ path: path.join(out, `${side}-${key}-open.png`) });
          expect(pageErrors).toEqual([]);
          expect(reading.overflowX).toBe(0);
          expect(reading.inView).toBe(true);
          expect(reading.whole).toBe(true);
          if (side === "after") {
            for (const never of expected.never) expect(reading.text + reading.label).not.toContain(never);
            if (expected.face) expect(reading.text).toContain(expected.face);
            else expect(reading.text).toContain(translate(lang, "composer.modelGroup"));
            if (name === "unknown" || name === "claude-unreported" || name === "unlisted" || name === "opus-old") {
              expect(opened.disabledTiers).toBeGreaterThan(0);
              /* The reason is visible text on the first screen, whole and in view, and says which hold it is. */
              expect(opened.hold).not.toBeNull();
              expect(opened.hold!.inView).toBe(true);
              expect(opened.hold!.clipped).toBe(false);
              if (viewport.touch) {
                /* The phone sheet's summary line is whole and in view too, and names no model the conversation lacks. */
                expect(opened.summary).not.toBeNull();
                expect(opened.summary!.inView).toBe(true);
                expect(opened.summary!.clipped).toBe(false);
                for (const never of expected.never) expect(opened.summary!.text).not.toContain(never);
              }
              expect(opened.hold!.text).toBe(name === "unknown" || name === "claude-unreported"
                ? translate(lang, "runtimeConfig.modelUnknown")
                : translate(lang, "runtimeConfig.modelUnlisted", { model: name === "unlisted" ? "gpt-5.5" : "Opus 4.1" }));
            } else {
              expect({ key, disabled: opened.disabledTiers }).toEqual({ key, disabled: 0 });
              expect(opened.hold).toBeNull();
            }
          }
        } finally { await context.close(); }
      }
      const file = "evidence/runtime-model-face/face.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
      fs.writeFileSync(file, JSON.stringify({ ...recorded, [side]: readings }, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`runtime model face: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 600_000);
});

describe("the runtime pill offers only current models and keeps a saved one", () => {
  /*
   * The production pill over the production composer: its model list for a
   * conversation saved on a retired Codex model, on Terra 6.1 at its top tier,
   * on Luna at its top tier, on the retired Haiku 4.5 and on Haiku 5.5 through
   * its alias, at the desktop width, one between it and the phone, and the
   * phone width, both languages, both schemes. Every model and tier row is
   * scrolled into view and measured from its text range. Frames go to
   * `.artifacts/runtime-model-picker/`, which is not committed.
   */
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
    { name: "desktop-900", width: 900, height: 800, touch: false },
    { name: "phone-390", width: 390, height: 844, touch: true },
  ] as const;
  const reasoningLabel = (lang: "en" | "uk", tier: string) => translate(lang, `reasoningTier.${tier}` as Parameters<typeof translate>[1]);
  const CODEX = ["GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.2-Astra", "GPT-6-Astra", "GPT-6.1-Sol", "GPT-6.1-Terra", "GPT-6-Luna"];
  const CLAUDE = ["Opus 5.5", "Fable 5.2", "Sonnet", "Claude Sonnet 5.5", "Haiku 5.5"];
  const FILES = {
    "legacy-sol": { models: [...CODEX, "GPT-5.6-Sol"], model: "GPT-5.6-Sol", tiers: 6, tier: "high" },
    "terra-ultra": { models: CODEX, model: "GPT-6.1-Terra", tiers: 6, tier: "ultra" },
    "luna-max": { models: CODEX, model: "GPT-6-Luna", tiers: 5, tier: "max" },
    "haiku-legacy": { models: [...CLAUDE, "Haiku 4.5"], model: "Haiku 4.5", tiers: null, tier: "max" },
    haiku: { models: CLAUDE, model: "Haiku 5.5", tiers: null, tier: "high" },
  } as const;

  browserTest("each model list names the current choices, keeps the saved one checked, and every row is whole", async () => {
    const out = path.resolve(".artifacts/runtime-model-picker");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserPid = browserServer.process().pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const [name, expected] of Object.entries(FILES)) for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=runtime-model-face&lang=${lang}&file=${name}`, { width: viewport.width, height: viewport.height },
          scheme, lang, "reduce", viewport.touch);
        const key = `${name}-${viewport.name}-${lang}-${scheme}`;
        try {
          const pill = page.locator("[data-runtime-pill]");
          await pill.waitFor();
          await pill.click();
          await page.locator("[data-runtime-popover], [data-runtime-sheet]").first().waitFor();
          /* Each row as text ranges see it once scrolled into view: one line, inside the window and every clipping ancestor. */
          const rows = (selector: string) => page.evaluate((selector) => [...document.querySelectorAll(selector)].map((row) => {
            row.scrollIntoView({ block: "nearest" });
            const text = row.querySelector(".truncate") ?? row;
            const range = document.createRange();
            range.selectNodeContents(text);
            const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
            const left = Math.min(...rects.map((r) => r.left)), right = Math.max(...rects.map((r) => r.right));
            const top = Math.min(...rects.map((r) => r.top)), bottom = Math.max(...rects.map((r) => r.bottom));
            let clipped = (text as HTMLElement).scrollWidth > (text as HTMLElement).clientWidth + 1;
            for (let ancestor = text.parentElement; ancestor; ancestor = ancestor.parentElement) {
              const style = getComputedStyle(ancestor);
              if (style.overflowX === "visible" && style.overflowY === "visible") continue;
              const box = ancestor.getBoundingClientRect();
              if (left < box.left - 0.5 || right > box.right + 0.5 || top < box.top - 0.5 || bottom > box.bottom + 0.5) clipped = true;
            }
            const box = row.getBoundingClientRect();
            return {
              text: text.textContent?.trim() ?? "", checked: row.getAttribute("aria-checked") === "true",
              lines: new Set(rects.map((r) => Math.round(r.top))).size, clipped,
              inView: left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight,
              height: Math.round(box.height), width: Math.round(box.width),
            };
          }), selector);
          const group = (label: string) => `[data-runtime-sheet] [role="radiogroup"][aria-label="${label}"] [data-runtime-sheet-row]`;
          const tierSelector = viewport.touch ? group(translate(lang, "composer.reasoningGroup")) : '[data-runtime-row="tier"]';
          const tiers = await rows(tierSelector);
          await page.screenshot({ path: path.join(out, `${key}-tiers.png`) });
          if (!viewport.touch) {
            await page.locator('[data-runtime-row="submenu"][data-runtime-value="model"]').click();
            await page.locator('[data-runtime-row="model"]').first().waitFor();
          }
          const models = await rows(viewport.touch ? group(translate(lang, "composer.modelGroup")) : '[data-runtime-row="model"]');
          const face = (await pill.textContent())?.trim() ?? "";
          readings[key] = { face, models, tiers };
          await page.screenshot({ path: path.join(out, `${key}-models.png`) });
          expect(pageErrors).toEqual([]);
          expect({ key, models: models.map((row) => row.text) }).toEqual({ key, models: [...expected.models] });
          expect({ key, checked: models.filter((row) => row.checked).map((row) => row.text) }).toEqual({ key, checked: [expected.model] });
          if (expected.tiers !== null) expect({ key, tiers: tiers.length }).toEqual({ key, tiers: expected.tiers });
          const checkedTier = tiers.filter((row) => row.checked);
          expect(checkedTier).toHaveLength(1);
          expect(checkedTier[0]!.text).toBe(viewport.touch ? expected.tier : reasoningLabel(lang, expected.tier));
          for (const row of [...models, ...tiers]) {
            expect({ key, row: row.text, lines: row.lines, clipped: row.clipped, inView: row.inView }).toEqual({ key, row: row.text, lines: 1, clipped: false, inView: true });
            if (viewport.touch) expect(row.height).toBeGreaterThanOrEqual(44);
          }
        } finally { await context.close(); }
      }
      const file = "evidence/runtime-model-picker/picker.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(readings, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`runtime model picker: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 900_000);
});

describe("a member picks an account of the project's list in the new agent's composer", () => {
  /*
   * The production new-agent composer (`DraftAgentPane`) as a member of a workspace sees it, over stubbed
   * server answers: a pool of both engines, of Claude only, no pool, a pool whose only account is not
   * signed in, a pool with a very long label, a launch the account list refuses, and the owner's unchanged
   * view with Account B outside any pool. Two desktop widths, both languages, both schemes. Every text
   * range of the open popover and of the status line is measured inside the window and inside every
   * clipping ancestor. Frames go to $LLV_EVIDENCE_DIR/member-account-chip (not committed); the readings
   * are `evidence/member-account-chip/readings.json`.
   */
  const FRAMES = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "member-account-chip");
  const VIEWPORTS = [{ name: "1440", width: 1440, height: 900 }, { name: "900", width: 900, height: 800 }] as const;
  const t = (lang: "en" | "uk", key: string, params?: Record<string, string | number>) => translate(lang, key as Parameters<typeof translate>[1], params as never);

  /** Every text range under `selector` against the window and the clipping ancestors; empty when whole. */
  const problems = (selector: string) => {
    const roots = [...document.querySelectorAll(selector)];
    const found: string[] = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width === 0) continue;
          if (rect.left < -0.5 || rect.right > innerWidth + 0.5 || rect.top < -0.5 || rect.bottom > innerHeight + 0.5) found.push(`outside window: ${node.textContent!.trim()}`);
          for (let ancestor = node.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
            const style = getComputedStyle(ancestor);
            if (style.overflowX === "visible" && style.overflowY === "visible") continue;
            const box = ancestor.getBoundingClientRect();
            if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) {
              found.push(`clipped by ${ancestor.tagName.toLowerCase()}: ${node.textContent!.trim()}`);
              break;
            }
          }
        }
      }
    }
    return found;
  };

  browserTest("the chip, its panels and a refusal fit and say the right thing in every language and scheme", async () => {
    fs.mkdirSync(FRAMES, { recursive: true });
    const served = await serveEvidenceFixture(FRAMES, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserPid = browserServer.process().pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const open = async (query: string, key: string) => {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=member-accounts&lang=${lang}&${query}`,
            { width: viewport.width, height: viewport.height }, scheme, lang, "reduce");
          await page.locator("[data-runtime-pill]").waitFor();
          /* The pool is read after the first paint. */
          await page.waitForFunction(() => window.performance.now() > 0);
          return { context, page, pageErrors, key: `${key}-${viewport.name}-${lang}-${scheme}` };
        };
        /* The composer, its popover and its status, with a margin: the rest of the window is empty canvas. */
        const shot = async (page: import("playwright-core").Page, key: string, label: string) => {
          /* A popover that is still taking its rows or being placed again has no final size: frame it only once
             its height and top are the same on two animation frames in a row. */
          await page.evaluate(() => new Promise<void>((resolve) => {
            let last = "";
            let same = 0;
            const tick = () => {
              const popover = document.querySelector("[data-runtime-popover]")?.getBoundingClientRect();
              const now = popover ? `${popover.top}:${popover.height}` : "none";
              same = now === last ? same + 1 : 0;
              last = now;
              if (same >= 2) resolve(); else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }));
          const box = await page.evaluate(() => {
            const rects = ["[data-kanban-draft]", "[data-runtime-popover]", '[data-testid="composer-status"]']
              .flatMap((selector) => [...document.querySelectorAll(selector)].map((element) => element.getBoundingClientRect()));
            const left = Math.max(0, Math.min(...rects.map((rect) => rect.left)) - 12), top = Math.max(0, Math.min(...rects.map((rect) => rect.top)) - 12);
            const right = Math.min(innerWidth, Math.max(...rects.map((rect) => rect.right)) + 12), bottom = Math.min(innerHeight, Math.max(...rects.map((rect) => rect.bottom)) + 12);
            return { x: left, y: top, width: right - left, height: bottom - top };
          });
          await page.screenshot({ path: path.join(FRAMES, `${key}-${label}.png`), clip: box });
        };
        const whole = async (page: import("playwright-core").Page, selector: string, key: string, label: string) => {
          const found = await page.evaluate(problems, selector);
          readings[`${key}-${label}`] = { problems: found };
          expect({ key, label, problems: found }).toEqual({ key, label, problems: [] });
        };
        const pill = (page: import("playwright-core").Page) => page.locator("[data-runtime-pill]");
        const popoverRows = (page: import("playwright-core").Page, kind: string) => page.locator(`[data-runtime-popover] [data-runtime-row="${kind}"]`);

        /* A pool of both engines: the face, the root, the account panel, the model panel, a pick. */
        {
          const { context, page, pageErrors, key } = await open("who=member&pool=both", "both");
          try {
            await page.locator('[data-runtime-pill]').click();
            const account = page.locator("[data-runtime-popover-account]");
            await account.waitFor();
            expect(await account.innerText()).toBe(t(lang, "draft.accountFromList"));
            await shot(page, key, "root");
            await whole(page, "[data-runtime-popover]", key, "root");
            await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
            await popoverRows(page, "account").first().waitFor();
            const rows = await popoverRows(page, "account").evaluateAll((nodes) => nodes.map((node) => [node.getAttribute("data-runtime-value"), node.getAttribute("aria-disabled"), node.textContent]));
            expect(rows.map((row) => row[0])).toEqual(["account-acct-a", "account-acct-c"]);
            expect(rows[1]![1]).toBe("true");
            expect(await page.locator("[data-runtime-row-note]").innerText()).toBe(t(lang, "draft.accountNotSignedIn"));
            readings[`${key}-account-rows`] = rows;
            await shot(page, key, "account");
            await whole(page, "[data-runtime-popover]", key, "account");
            await popoverRows(page, "account").nth(1).click({ force: true });
            expect(await pill(page).locator("[data-runtime-pill-next-account]").count()).toBe(0);
            await popoverRows(page, "back").click();
            await page.locator('[data-runtime-popover] [data-runtime-value="model"]').click();
            await popoverRows(page, "model").first().waitFor();
            const models = await popoverRows(page, "model").evaluateAll((nodes) => nodes.map((node) => node.textContent!.split(" · ")[0]));
            expect([...new Set(models)]).toEqual(["Claude", "Codex"]);
            await shot(page, key, "models");
            await whole(page, "[data-runtime-popover]", key, "models");
            await popoverRows(page, "back").click();
            await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
            await popoverRows(page, "account").first().click();
            expect((await pill(page).locator("[data-runtime-pill-next-account]").innerText()).trim()).toBe("→ Account A");
            await shot(page, key, "picked");
            await whole(page, "[data-runtime-pill]", key, "picked-face");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }

        /* One engine only, no pool, only a signed-out account, and a long label. */
        {
          const { context, page, pageErrors, key } = await open("who=member&pool=claude", "claude");
          try {
            await pill(page).click();
            const account = page.locator("[data-runtime-popover-account]");
            await account.waitFor();
            expect(await account.innerText()).toBe(t(lang, "draft.accountFromList"));
            await shot(page, key, "root");
            await whole(page, "[data-runtime-popover]", key, "root");
            await page.locator('[data-runtime-popover] [data-runtime-value="model"]').click();
            await popoverRows(page, "model").first().waitFor();
            const models = await popoverRows(page, "model").evaluateAll((nodes) => nodes.map((node) => node.textContent!.split(" · ")[0]));
            expect([...new Set(models)]).toEqual(["Claude"]);
            await shot(page, key, "models");
            await whole(page, "[data-runtime-popover]", key, "models");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
        {
          const { context, page, pageErrors, key } = await open("who=member&pool=none", "none");
          try {
            await pill(page).click();
            const account = page.locator("[data-runtime-popover-account]");
            await account.waitFor();
            expect(await account.innerText()).toBe(t(lang, "draft.accountNoList"));
            expect(await page.locator('[data-runtime-popover] [data-runtime-value="account"]').count()).toBe(0);
            await shot(page, key, "root");
            await whole(page, "[data-runtime-popover]", key, "root");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
        {
          const { context, page, pageErrors, key } = await open("who=member&pool=signedout", "signedout");
          try {
            await pill(page).click();
            /* No account of the list can take a launch: the root line says so and who can sign in, and promises no start. */
            const account = page.locator("[data-runtime-popover-account]");
            await account.waitFor();
            expect(await account.innerText()).toBe(t(lang, "draft.accountNoneSignedIn"));
            /* The same surface says one thing: the Account row reads «not signed in», never «automatic». */
            const accountRow = await page.locator('[data-runtime-popover] [data-runtime-value="account"] [data-runtime-row-label] + span').innerText();
            expect(accountRow).toBe(t(lang, "draft.accountNotSignedIn"));
            expect(accountRow).not.toBe(t(lang, "draft.accountAutomatic"));
            await shot(page, key, "root");
            await whole(page, "[data-runtime-popover]", key, "root");
            await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
            await popoverRows(page, "account").first().waitFor();
            expect(await popoverRows(page, "account").first().getAttribute("aria-disabled")).toBe("true");
            await shot(page, key, "account");
            await whole(page, "[data-runtime-popover]", key, "account");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
        {
          const { context, page, pageErrors, key } = await open("who=member&pool=long", "long");
          try {
            await pill(page).click();
            await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
            await popoverRows(page, "account").first().waitFor();
            await shot(page, key, "account");
            await whole(page, "[data-runtime-popover]", key, "account");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }

        /* A launch the list refuses: the words, the text back, the pick dropped. */
        for (const [pool, reason] of [["both", "draftAccountRefusedOutsideList"], ["none", "draftAccountRefusedNoList"]] as const) {
          const { context, page, pageErrors, key } = await open(`who=member&pool=${pool}&refused=1`, `refused-${pool}`);
          try {
            if (pool === "both") {
              await pill(page).click();
              await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
              await popoverRows(page, "account").first().click();
            }
            await page.locator("textarea").fill("Refused launch text");
            await page.locator("textarea").press("Enter");
            const status = page.locator('[data-testid="composer-status"]');
            await status.waitFor();
            expect(await status.innerText()).toBe(reason === "draftAccountRefusedOutsideList"
              ? t(lang, "draft.accountRefusedOutsideList", { account: "Account A" }) : t(lang, "draft.accountRefusedNoList"));
            expect(await page.locator("textarea").inputValue()).toBe("Refused launch text");
            expect(await pill(page).locator("[data-runtime-pill-next-account]").count()).toBe(0);
            await shot(page, key, "refused");
            await whole(page, '[data-testid="composer-status"]', key, "refused");
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }

        /* The owner's view is not narrowed: every account, Account B included, and no member route read. */
        {
          const { context, page, pageErrors, key } = await open("who=owner&pool=both", "owner");
          try {
            await pill(page).click();
            await page.locator('[data-runtime-popover] [data-runtime-value="account"]').click();
            await popoverRows(page, "account").first().waitFor();
            await page.waitForFunction(() => document.querySelectorAll('[data-runtime-popover] [data-runtime-row="account"]').length >= 2);
            const labels = await popoverRows(page, "account").evaluateAll((nodes) => nodes.map((node) => node.querySelector("[data-runtime-row-label]")!.textContent));
            expect(labels).toEqual(["Account A", "Account B"]);
            const requests = await page.evaluate(() => (window as unknown as { memberAccounts: { requests(): string[] } }).memberAccounts.requests());
            expect(requests.some((request) => request.includes("project-accounts"))).toBe(false);
            await shot(page, key, "account");
            await whole(page, "[data-runtime-popover]", key, "account");
            /* Both account rows are whole inside the popover when it is framed. */
            const inside = await page.evaluate(() => {
              const popover = document.querySelector("[data-runtime-popover]")!.getBoundingClientRect();
              return [...document.querySelectorAll('[data-runtime-popover] [data-runtime-row="account"]')]
                .every((row) => row.getBoundingClientRect().bottom <= popover.bottom + 0.5);
            });
            expect(inside).toBe(true);
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
      }
      const file = "evidence/member-account-chip/readings.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(readings, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`member account chip: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 900_000);
});

describe("the headers name the model the conversation runs on", () => {
  /*
   * The pane's own header chip, the board reader's header chip and a relay
   * chat reader's header chip over the production components, at the desktop
   * width and one between it and the phone, both languages, both schemes; the
   * relay reader at the phone width too.
   * `LLV_MODEL_FACE_SIDE=before` records what a checkout that names the engine
   * draws; the default records `after` and gates it. Frames go to
   * `.artifacts/runtime-model-face/`, which is not committed.
   */
  const side = process.env.LLV_MODEL_FACE_SIDE === "before" ? "before" : "after";
  const CASES = {
    luna: { shown: "gpt-6-luna", never: ["Sol"] },
    unknown: { shown: "Codex", never: ["Sol", "gpt-"] },
    unlisted: { shown: "gpt-5.5", never: ["Sol"] },
    sonnet: { shown: "Sonnet 5.5", never: ["Opus"] },
    fable: { shown: "Fable 5.1", never: ["Opus", "Sonnet", "Fable 5.2"] },
    fable52: { shown: "Fable 5.2", never: ["Opus", "Sonnet", "Fable 5.1"] },
  } as const;
  const VIEWPORTS = [{ name: "desktop-1440", width: 1440, height: 900 }, { name: "desktop-900", width: 900, height: 800 }] as const;
  const PHONE = { name: "phone-390", width: 390, height: 844 } as const;

  browserTest("the pane header and the reader header show the observed or requested model, or the engine's name, never the engine default", async () => {
    const out = path.resolve(".artifacts/runtime-model-face");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserPid = browserServer.process().pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const [name, expected] of Object.entries(CASES)) for (const part of ["branch", "reader", "relay"] as const) for (const viewport of part === "relay" ? [...VIEWPORTS, PHONE] : VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=runtime-model-face-headers&lang=${lang}&file=${name}&part=${part}`, { width: viewport.width, height: viewport.height }, scheme, lang, "reduce", viewport.width < 600);
        const key = `${name}-${part}-${viewport.name}-${lang}-${scheme}`;
        try {
          await page.locator("[data-evidence-case]").waitFor({ timeout: 15_000 }).catch((error: Error) => { throw new Error(`${error.message}; page errors: ${pageErrors.join(" | ")}`); });
          /* The relay chat opens from its row into the read-only reader, as an operator opens it. */
          if (part === "relay") {
            await page.locator("[data-relay-chat] button").first().click();
            await page.locator("[data-relay-chat-reader]").waitFor({ timeout: 15_000 });
          }
          await page.waitForTimeout(600);
          const reading = await page.evaluate((which) => {
            /* The identity chips the header draws: the model chip, and the engine's name where it names no model. */
            const chips = [...document.querySelectorAll<HTMLElement>(which === "reader"
              ? ".ch-engine, .ch-model"
              : which === "relay" ? "[data-relay-chat-reader] .ch-engine, [data-relay-chat-reader] .ch-model"
              : '[data-testid="mobile-conv-meta"] span.rounded-full.font-mono, [data-testid="mobile-conv-meta"] span.rounded-full.font-bold')].filter((element) => element.getClientRects().length > 0);
            const range = document.createRange();
            const measured = chips.map((chip) => {
              range.selectNodeContents(chip);
              const drawn = range.getBoundingClientRect();
              const box = chip.getBoundingClientRect();
              return {
                text: (chip.textContent ?? "").trim(),
                whole: chip.scrollWidth <= chip.clientWidth + 1,
                drawnInBox: drawn.left >= box.left - 0.5 && drawn.right <= box.right + 0.5,
                inView: drawn.left >= 0 && drawn.right <= innerWidth && drawn.top >= 0 && drawn.bottom <= innerHeight,
              };
            });
            return {
              text: measured.map((chip) => chip.text).join(" | "), chips: measured,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          }, part);
          readings[key] = reading;
          await page.screenshot({ path: path.join(out, `${side}-headers-${key}.png`) });
          expect(pageErrors).toEqual([]);
          if (side === "after") {
            expect(reading.text).toContain(expected.shown);
            for (const never of expected.never) expect(reading.text).not.toContain(never);
            expect(reading.chips.length).toBeGreaterThan(0);
            expect({ key, cut: reading.chips.filter((chip) => !(chip.whole && chip.drawnInBox && chip.inView)) }).toEqual({ key, cut: [] });
            expect(reading.overflowX).toBe(0);
          }
        } finally { await context.close(); }
      }
      const file = "evidence/runtime-model-face/headers-desktop.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
      fs.writeFileSync(file, JSON.stringify({ ...recorded, [side]: readings }, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`runtime model face headers: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 600_000);
});

describe("retained message notice over the composer", () => {
  /*
   * The operator's report of 2026-10-07: a boxed «Автоматичну перевірку
   * зупинено» over the composer whose «Перевірити доставку» did nothing. Over
   * the production composer with two messages retained in the browser's
   * storage: the one whose delivery ended while the tab was away clears on
   * open; the other stays one line with Re-check and ×, a tap reads its
   * operation record and says it checked, and once the record says delivered
   * the next tap takes the line away. A phone with touch and a desktop, both
   * languages. Geometry goes to `evidence/delivery-check-notice/line.json`;
   * frames to `.artifacts/delivery-check-notice/`, which is not committed.
   */
  const VIEWPORTS = [
    { name: "phone-390", width: 390, height: 844, touch: true },
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
  ] as const;

  browserTest("one line, a tap rechecks, a settled delivery takes it away", async () => {
    const out = path.resolve(".artifacts/delivery-check-notice");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browserServer = await chromium.launchServer(LAUNCH);
    const browserPid = browserServer.process().pid;
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const readings: Record<string, unknown> = {};
    try {
      for (const viewport of VIEWPORTS) for (const lang of ["uk", "en"] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=payload-notice&lang=${lang}`,
          { width: viewport.width, height: viewport.height }, "dark", lang, "reduce", viewport.touch);
        const key = `${viewport.name}-${lang}`;
        const owed = page.locator('[data-payload-key="payload-notice-owed"]');
        const recheck = owed.locator("[data-payload-recheck]");
        const press = async () => (viewport.touch ? recheck.tap() : recheck.click());
        const reads = async () => Number(await page.locator("[data-fixture-operation-reads]").textContent());
        try {
          await owed.waitFor();
          /* The earlier message's delivery ended while the tab was away: its
             record is read on open and its line never stays. */
          await page.waitForFunction(() => !document.querySelector('[data-payload-key="payload-notice-earlier"]'));
          const read = () => page.evaluate(() => {
            const line = document.querySelector('[data-payload-key="payload-notice-owed"]') as HTMLElement;
            const text = line.querySelector("[data-payload-reason]") as HTMLElement;
            const field = document.querySelector("textarea")!.getBoundingClientRect();
            const rect = line.getBoundingClientRect();
            const style = getComputedStyle(line);
            const actions = [...line.querySelectorAll("button")].map((button) => {
              const box = button.getBoundingClientRect();
              return { label: button.getAttribute("aria-label"), width: Math.round(box.width), height: Math.round(box.height) };
            });
            const excerpt = (line.querySelector("[data-payload-excerpt]") as HTMLElement).getBoundingClientRect();
            const shown = text.getBoundingClientRect();
            return {
              height: Math.round(rect.height), width: Math.round(rect.width),
              /* How much of the message excerpt the line actually shows. */
              excerptShown: Math.round(Math.max(0, Math.min(excerpt.right, shown.right) - excerpt.left)),
              statusWidth: Math.round((line.querySelector('[role="status"]') as HTMLElement).getBoundingClientRect().width),
              lineHeight: parseFloat(getComputedStyle(text).lineHeight),
              textHeight: Math.round(text.getBoundingClientRect().height - parseFloat(getComputedStyle(text).paddingTop) - parseFloat(getComputedStyle(text).paddingBottom)),
              border: style.borderTopWidth, paragraphs: line.querySelectorAll("p").length,
              status: line.querySelector('[role="status"]')?.textContent,
              text: text.textContent, actions,
              clearOfField: rect.bottom <= field.top + 0.5,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          });
          const before = await read();
          await page.screenshot({ path: path.join(out, `${key}-owed.png`) });
          expect(before.status).toBe(translate(lang, "composer.deliveryCheckEnded"));
          expect(before.text).toContain("Here is the phone screenshot");
          expect(before.text).not.toContain(lang === "uk" ? "Автоматичну перевірку" : "Automatic checking");
          expect(before.paragraphs).toBe(0);
          expect(before.border).toBe("0px");
          /* On the desktop the text is one line high. On the phone the message
             has the line under the state. The row is no taller than its touch targets. */
          const textLines = viewport.touch ? 2 : 1;
          expect(before.textHeight).toBeLessThanOrEqual(Math.ceil(before.lineHeight * textLines) + 1);
          expect(before.height).toBeLessThanOrEqual(viewport.touch ? 44 : 24);
          expect(before.actions.map((action) => action.label))
            .toEqual([translate(lang, "composer.payloadRecheck"), translate(lang, "runtime.receipt.dismiss")]);
          for (const action of before.actions) expect(action.height).toBe(viewport.touch ? 44 : 24);
          expect(before.clearOfField).toBe(true);
          expect(before.overflowX).toBe(0);

          /* A tap reads the record and the line says it checked. */
          const readsBefore = await reads();
          await press();
          await owed.locator("[data-payload-checked]").waitFor();
          await page.waitForFunction((count) => Number(document.querySelector("[data-fixture-operation-reads]")?.textContent) > count, readsBefore);
          const checked = await read();
          /* Still unconfirmed: the status itself carries the time of the
             check, so the tap shows a result where a 390 px phone can see it. */
          expect(checked.status).toMatch(new RegExp(`^${translate(lang, "composer.deliveryCheckEndedAt", { time: "\\d\\d:\\d\\d" })}$`));
          expect(checked.status).not.toBe(before.status);
          const visible = await page.evaluate(() => {
            const status = document.querySelector('[data-payload-key="payload-notice-owed"] [role="status"]') as HTMLElement;
            const reason = status.parentElement!.getBoundingClientRect();
            const box = status.getBoundingClientRect();
            return box.left >= reason.left && box.right <= reason.right + 0.5;
          });
          expect(visible).toBe(true);
          expect(checked.textHeight).toBeLessThanOrEqual(Math.ceil(checked.lineHeight * textLines) + 1);
          /* The checked status is no wider than the one it replaces, so the
             excerpt keeps its room. */
          expect(checked.statusWidth).toBeLessThanOrEqual(before.statusWidth);
          expect(checked.excerptShown).toBeGreaterThanOrEqual(before.excerptShown);
          expect(checked.overflowX).toBe(0);
          await page.screenshot({ path: path.join(out, `${key}-checked.png`) });

          /* Delivered: the next tap takes the line and the region away. */
          await page.evaluate(() => (window as unknown as { payloadNotice: { deliver(): void } }).payloadNotice.deliver());
          await press();
          await page.waitForFunction(() => !document.querySelector('[data-testid="composer-payload-recovery"]'));
          await page.screenshot({ path: path.join(out, `${key}-settled.png`) });
          readings[key] = { before, checked };
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }

        /* × hides the line for that message. */
        const second = await openFixture(browser, `${served.base}?case=payload-notice&lang=${lang}`,
          { width: viewport.width, height: viewport.height }, "dark", lang, "reduce", viewport.touch);
        try {
          const line = second.page.locator('[data-payload-key="payload-notice-owed"]');
          await line.waitFor();
          const dismiss = line.locator("[data-payload-dismiss]");
          if (viewport.touch) await dismiss.tap(); else await dismiss.click();
          await second.page.waitForFunction(() => !document.querySelector("[data-payload-key]"));
          expect(second.pageErrors).toEqual([]);
        } finally { await second.context.close(); }
      }
      const file = "evidence/delivery-check-notice/line.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(readings, null, 2) + "\n");
    } finally {
      await browser.close();
      await browserServer.close();
      console.error(`retained message notice: closed owned browser PID ${browserPid}`);
      served.stop();
    }
  }, 300_000);
});

describe("the transcript keeps 60% of its column beside the composer's own row", () => {
  /*
   * The operator's decision on the prototype review of 2026-10-11: whatever
   * sits under the conversation — undelivered sends, the way back to the
   * tail, a long draft, the agent's buttons — the transcript keeps at least
   * 60% of the column it shares with the composer, on the seat, on the phone
   * and in the agent window. Nothing is drawn above the input field at rest
   * but the phone's one row over it: «mine N/M» and the undelivered chip
   * stand there, and on the desktop they end the field's bottom row with
   * «⋯ More actions», Stop is its own button
   * beside Send while the agent works, and «↓ N new» floats at the feed's
   * bottom right over a faded edge.
   *
   * Over the fixture's `own-message-steps` case: the production BranchPane at
   * the window's width and at 440 px (the agent window's pane), the
   * orchestrator's conversation as the seat column holds it, and the phone,
   * in both languages. Per moment: the feed's scrollport, what the operator
   * reads, against its column ([data-conversation-body], or the orchestrator's
   * conversation), what is drawn between the transcript and the field, where
   * each control sits, whether «↓ N new» covers any of the feed's readable
   * band (the faded edge excluded), whether any control of the composer lies
   * over another, and sideways overflow.
   *
   *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=<chrome> \
   *     bun test src/components/conversation/conversationWindow.browser.test.tsx -t "keeps 60% of its column"
   *
   * Frames go to `.artifacts/transcript-floor/` (not committed); the
   * measurements to `evidence/transcript-floor/readings.json`.
   */
  const OUT = path.resolve(".artifacts/transcript-floor");
  const EVIDENCE = path.resolve("evidence/transcript-floor");
  const SURFACES = [
    { name: "pane-1440", width: 1440, height: 900, phone: false, pane: 0, surface: "pane" },
    { name: "agent-window-1440", width: 1440, height: 900, phone: false, pane: 560, surface: "pane" },
    { name: "seat-1440", width: 1440, height: 900, phone: false, pane: 660, surface: "seat" },
    { name: "pane-1000", width: 1000, height: 700, phone: false, pane: 0, surface: "pane" },
    { name: "agent-window-1000", width: 1000, height: 700, phone: false, pane: 440, surface: "pane" },
    { name: "seat-1000", width: 1000, height: 700, phone: false, pane: 440, surface: "seat" },
    { name: "phone-390", width: 390, height: 844, phone: true, pane: 0, surface: "pane" },
  ] as const;
  const LANGS = ["uk", "en"] as const;
  const FLOOR = 0.6;
  const DRAFT = "one\ntwo\nthree\nfour\nfive\nsix";
  /** `LLV_FLOOR_ONLY=seat-1000-uk,phone-390-en` narrows a run to those surfaces and languages. */
  const ONLY = process.env.LLV_FLOOR_ONLY?.split(",");

  type Box = [x: number, y: number, width: number, height: number];
  interface Reading {
    column: number; transcript: number;
    share: number;
    /** The feed's own scrollport, what the operator reads: the floor's measure. */
    feedShare: number;
    /** Anything drawn between the transcript and the field. */
    aboveField: string[];
    region: boolean;
    chip: { text: string; box: Box; place: string } | null;
    list: {
      box: Box; retryAll: string | null; aboveField: boolean;
      /** The header's own text: the chip already names the state and the count. */
      header: string;
      /** The first settled failure row and its Retry: whole inside the list's visible part, nothing sliced through. */
      firstFailed: { whole: boolean; retryWhole: boolean } | null;
      /** A control of the list cut through by its edge or by the field. */
      sliced: string[];
      /** The fade that says rows lie below, when the list scrolls. */
      moreBelow: boolean;
      scrolls: boolean;
      retryAllBox: Box | null;
    } | null;
    more: { box: Box; place: string } | null;
    steps: { text: string; place: string } | null;
    stop: { box: Box; beside: boolean; gap: number; label: string | null } | null;
    send: { box: Box; slot: string | null };
    pill: { text: string; box: Box; readableOverlap: number; faded: boolean } | null;
    field: { lines: number; height: number; scrolls: boolean };
    eyeChip: boolean;
    strayStrip: boolean;
    /** Controls of the composer's own rows that overlap, leave the form or are covered at their centre. */
    collisions: string[];
    overflowX: number;
  }

  const read = (page: import("playwright-core").Page) => page.evaluate((): Reading => {
    const box = (element: Element): Box => {
      const rect = element.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * 10) / 10) as Box;
    };
    const shown = (element: Element | null): element is HTMLElement => {
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== "hidden" && !element.closest("[hidden]");
    };
    const place = (element: Element) => element.closest("[data-composer-row-controls]") ? "bottom-row"
      : element.closest(".fld-over") ? "phone-row"
        : element.closest('[data-testid="composer-input-unit"]') ? "input-unit" : "elsewhere";
    const column = (document.querySelector("[data-conversation-body]") ?? document.querySelector("[data-orchestrator-conversation]"))!;
    const transcript = column.querySelector("[data-composer-yields]")!;
    const scroller = column.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
    const form = column.querySelector("form")!;
    const unit = form.querySelector('[data-testid="composer-input-unit"]')!;
    const columnHeight = column.getBoundingClientRect().height;
    const transcriptHeight = transcript.getBoundingClientRect().height;
    /* Between the transcript's bottom and the field's top: every shown element
       that is not the transcript, the form's own frame or the field's unit. */
    const top = transcript.getBoundingClientRect().bottom;
    const fieldTop = (unit.querySelector("[data-mobile2-composer]") ?? unit.querySelector("textarea")!.parentElement!).getBoundingClientRect().top;
    /* The phone's one row over the field, and the grip it turns into while the operator writes, are the composer's own. */
    const aboveField = [...column.querySelectorAll<HTMLElement>("button, summary, details, [data-own-steps], [data-agent-control-strip], [data-testid='composer-accessories'] > *")]
      .filter((element) => shown(element) && !transcript.contains(element) && !element.closest(".fld-top"))
      .filter((element) => { const rect = element.getBoundingClientRect(); return rect.top >= top - 0.5 && rect.bottom <= fieldTop + 0.5; })
      .map((element) => element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? element.tagName.toLowerCase());
    const chip = column.querySelector("[data-receipts-chip]");
    const list = column.querySelector("[data-runtime-receipt-stack]");
    const more = column.querySelector("[data-composer-more-actions]");
    const steps = column.querySelector('[data-own-steps]');
    const stop = column.querySelector("[data-composer-interrupt]");
    const send = form.querySelector("button[type=submit], [data-mobile2-send]")!;
    const pillButton = column.querySelector("[data-feed-jump-pill]")?.closest("button") ?? null;
    const feed = scroller.getBoundingClientRect();
    const faded = scroller.hasAttribute("data-feed-faded");
    const readableBottom = feed.bottom - (faded ? 44 : 0);
    const field = unit.querySelector("textarea")!;
    const lineHeight = parseFloat(getComputedStyle(field).lineHeight) || 18;
    /* Every control of the composer's unit — the field's row, the bottom row,
       the phone's row — keeps its own box: inside the form, on top at its
       centre, and clear of every other control. */
    const formBox = form.getBoundingClientRect();
    const controls = [...unit.querySelectorAll<HTMLElement>("button")].filter(shown);
    const named = (element: HTMLElement) => element.getAttribute("aria-label") ?? (element.innerText.trim() || element.tagName.toLowerCase());
    const collisions: string[] = [];
    controls.forEach((control, index) => {
      const a = control.getBoundingClientRect();
      if (a.left < formBox.left - 0.5 || a.right > formBox.right + 0.5) collisions.push(`${named(control)} leaves the form`);
      const hit = document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2);
      if (!hit || !(hit === control || control.contains(hit))) collisions.push(`${named(control)} is covered at its centre`);
      for (const other of controls.slice(index + 1)) {
        if (other.contains(control) || control.contains(other)) continue;
        const b = other.getBoundingClientRect();
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (width > 0.5 && height > 0.5) collisions.push(`${named(control)} overlaps ${named(other)}`);
      }
    });
    return {
      column: Math.round(columnHeight), transcript: Math.round(transcriptHeight),
      share: Math.round((transcriptHeight / columnHeight) * 1000) / 1000,
      feedShare: Math.round((feed.height / columnHeight) * 1000) / 1000,
      aboveField,
      region: shown(form.querySelector('[data-testid="composer-accessories"]')),
      chip: shown(chip) ? { text: chip.innerText.replace(/\s+/g, " ").trim(), box: box(chip), place: place(chip) } : null,
      list: shown(list) ? (() => {
        /* Its visible part: the list's own frame, inside the region that ends above the field. */
        const frame = list.getBoundingClientRect();
        const region = (list.closest('[data-testid="composer-accessories"]') ?? list).getBoundingClientRect();
        const visibleTop = Math.max(frame.top, region.top);
        const visibleBottom = Math.min(frame.bottom, region.bottom, fieldTop);
        const inside = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return rect.top >= visibleTop - 0.5 && rect.bottom <= visibleBottom + 0.5;
        };
        const isRetry = (button: Element) => /^(Повторити|Retry)$/.test(button.textContent?.trim() ?? "");
        const header = list.querySelector("summary");
        const headerBottom = header ? header.getBoundingClientRect().bottom : visibleTop;
        const retryAllButton = list.querySelector("[data-receipts-retry-failed]");
        const failedRow = [...list.querySelectorAll<HTMLElement>("[data-runtime-receipt-details] > div")]
          .find((row) => row.querySelector('[data-receipt-status="failed"]') && [...row.querySelectorAll("button")].some((button) => isRetry(button)));
        const failedRetry = failedRow ? [...failedRow.querySelectorAll("button")].find((button) => isRetry(button)) : null;
        /* The first failed row is the one the operator acts on: none of its controls is cut by the list's
           edge or hidden under the sticky header. Rows below it may run into the fade that says the list scrolls. */
        const sliced = [...(failedRow ?? list).querySelectorAll<HTMLElement>("button")].filter((button) => {
          if (button.closest("summary")) return false;
          const rect = button.getBoundingClientRect();
          if (rect.height === 0) return false;
          const straddlesBottom = rect.top < visibleBottom - 0.5 && rect.bottom > visibleBottom + 0.5;
          const straddlesHeader = rect.top < headerBottom - 0.5 && rect.bottom > headerBottom + 0.5;
          return straddlesBottom || straddlesHeader;
        }).map((button) => button.textContent?.trim() || button.getAttribute("aria-label") || "button");
        return {
          box: box(list),
          retryAll: retryAllButton?.textContent ?? null,
          aboveField: visibleBottom <= fieldTop + 0.5,
          header: header ? [...header.children].filter((child) => !child.matches(".sr-only, [hidden]") && child.getBoundingClientRect().width > 0)
          .map((child) => (child as HTMLElement).innerText ?? "").join(" ").replace(/\s+/g, " ").trim() : "",
          firstFailed: failedRow ? { whole: inside(failedRow), retryWhole: failedRetry ? inside(failedRetry) : false } : null,
          sliced,
          moreBelow: Boolean(list.querySelector("[data-receipt-more-below]")),
          scrolls: list.scrollHeight > list.clientHeight + 1,
          retryAllBox: retryAllButton ? box(retryAllButton) : null,
        };
      })() : null,
      more: shown(more) ? { box: box(more), place: place(more) } : null,
      steps: shown(steps) ? { text: steps.innerText.replace(/\s+/g, " ").trim(), place: steps.getAttribute("data-own-steps") === "composer" ? place(steps) : "row-above-composer" } : null,
      stop: shown(stop) ? (() => {
        const a = stop.getBoundingClientRect();
        const b = send.getBoundingClientRect();
        const gap = Math.round((b.left - a.right) * 10) / 10;
        return { box: box(stop), beside: gap >= 0 && gap <= 12 && Math.abs((a.top + a.height / 2) - (b.top + b.height / 2)) <= 2, gap, label: stop.getAttribute("aria-label") };
      })() : null,
      send: { box: box(send), slot: send.getAttribute("data-mobile2-send") },
      pill: shown(pillButton) ? (() => {
        const rect = pillButton.getBoundingClientRect();
        const overlap = Math.max(0, Math.min(rect.bottom, readableBottom) - Math.max(rect.top, feed.top)) * Math.max(0, Math.min(rect.right, feed.right) - Math.max(rect.left, feed.left));
        return { text: (pillButton.textContent ?? "").trim(), box: box(pillButton), readableOverlap: Math.round(overlap), faded };
      })() : null,
      field: { lines: field.value ? field.value.split("\n").length : 0, height: Math.round(field.getBoundingClientRect().height), scrolls: field.scrollHeight > field.clientHeight + 1 && Math.round(field.clientHeight / lineHeight) >= 1 },
      eyeChip: Boolean(column.querySelector("[data-selected-context]")),
      strayStrip: [...column.querySelectorAll("[data-agent-control-strip]")].some((element) => element.getAttribute("data-strip-layout") !== "composer" && shown(element)),
      collisions,
      overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
    };
  });

  browserTest("rest, three undelivered, the list, «9 new», a six-line draft, the agent working and all at once keep the floor", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const failures: string[] = [];
    const readings: Record<string, Record<string, Reading>> = {};
    try {
      await Promise.all(SURFACES.flatMap((surface) => LANGS.map(async (lang) => {
        const where = `${surface.name}-${lang}`;
        if (ONLY && !ONLY.includes(where)) return;
        const query = `case=own-message-steps&lang=${lang}${surface.pane ? `&pane=${surface.pane}` : ""}&surface=${surface.surface}`;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?${query}`, { width: surface.width, height: surface.height }, "dark", lang, "reduce", surface.phone);
        const fail = (moment: string, what: string) => failures.push(`${where} ${moment}: ${what}`);
        const control = (script: string) => page.evaluate(script);
        const record = async (moment: string): Promise<Reading> => {
          await page.waitForTimeout(450);
          const reading = await read(page);
          (readings[where] ??= {})[moment] = reading;
          await page.screenshot({ path: path.join(OUT, `${where}-${moment}.png`) });
          /* What the operator reads keeps the floor: the feed's own scrollport. */
          if (reading.feedShare < FLOOR - 0.002) fail(moment, `the transcript keeps ${Math.round(reading.feedShare * 1000) / 10}% of its column`);
          if (reading.overflowX) fail(moment, `the page scrolls sideways by ${reading.overflowX}`);
          if (reading.eyeChip) fail(moment, "the eye chip is drawn");
          if (reading.strayStrip) fail(moment, "the agent's controls are a strip outside the composer");
          for (const collision of reading.collisions) fail(moment, collision);
          if (reading.steps && reading.steps.place !== (surface.phone ? "phone-row" : "bottom-row")) fail(moment, `«mine» sits in ${reading.steps.place}`);
          if (!surface.phone && (!reading.more || reading.more.place !== "bottom-row")) fail(moment, "«⋯ More actions» is not at the end of the bottom row");
          if (reading.chip && reading.chip.place !== (surface.phone ? "phone-row" : "bottom-row")) fail(moment, `the undelivered chip sits in ${reading.chip.place}`);
          if (reading.pill && reading.pill.readableOverlap > 0) fail(moment, `«↓ new» covers ${reading.pill.readableOverlap} px² of the readable band`);
          return reading;
        };
        try {
          await page.locator("[data-own-message]").first().waitFor({ timeout: 20_000 });
          await page.waitForTimeout(650);

          const rest = await record("rest");
          if (rest.region || rest.aboveField.length) fail("rest", `drawn above the field: ${rest.aboveField.join(", ") || "the region"}`);
          if (rest.stop) fail("rest", "Stop shows with no turn running");

          await control("window.ownSteps.undelivered(3)");
          const undelivered = await record("three-undelivered");
          /* Two failed; the third is only unconfirmed, which has its own count. */
          if (!undelivered.chip?.text.includes("2")) fail("three-undelivered", `the chip reads ${JSON.stringify(undelivered.chip?.text)}`);
          if (undelivered.list || undelivered.region) fail("three-undelivered", "the list is drawn before it is asked for");
          if (undelivered.aboveField.length) fail("three-undelivered", `drawn above the field: ${undelivered.aboveField.join(", ")}`);

          await page.locator("[data-receipts-chip]").click();
          const open = await record("list-open");
          if (!open.list?.aboveField) fail("list-open", "the list is not open above the field");
          if (!open.list?.retryAll?.includes("2")) fail("list-open", `«Retry failed» reads ${JSON.stringify(open.list?.retryAll)}`);
          /* The chip names the state and the count, so the desktop's header does
             not say it again; the phone hides the chip's line while the list is
             open, so there the header leads with the chip's own words. */
          const headerPattern = surface.phone
            ? /^(Не доставлено|Not delivered): \d+ (Повторити невдалі|Retry failed)( \(\d+\))?$/
            : /^(Повторити невдалі|Retry failed)( \(\d+\))?$/;
          if (open.list && !headerPattern.test(open.list.header)) fail("list-open", `the list's header reads ${JSON.stringify(open.list.header)}`);
          if (open.list?.firstFailed && !(open.list.firstFailed.whole && open.list.firstFailed.retryWhole)) fail("list-open", "the first failed row or its Retry is cut off");
          if (open.list && !open.list.firstFailed) fail("list-open", "no failed row with its Retry is in the list");
          if (open.list?.sliced.length) fail("list-open", `cut through mid-control: ${open.list.sliced.join(", ")}`);
          if (open.list?.scrolls && !open.list.moreBelow) fail("list-open", "the list scrolls with no fade at its foot");
          /* The bulk button is a pill inset from the header, like the row buttons: clear of the frame's top edge. */
          if (open.list?.retryAllBox && open.list.retryAllBox[1] - open.list.box[1] < (surface.phone ? 4 : 2)) fail("list-open", "«Retry failed» touches the list's top edge");
          /* The phone's list takes its row's place; the desktop's chip closes it again. */
          /* Its chevron, at the header's start: the header's other end is «Retry failed». */
          if (surface.phone) await page.locator("[data-runtime-receipt-stack] > summary").click({ position: { x: 10, y: 22 } });
          else await page.locator("[data-receipts-chip]").click();

          /* Away from the tail, nine rows arrive. */
          await page.locator("[data-log-feed-scroller]").hover();
          await page.mouse.wheel(0, -900);
          await page.waitForTimeout(500);
          await control("window.ownSteps.arrive('replies', 9)");
          await page.locator("[data-feed-jump-pill]").waitFor({ timeout: 10_000 });
          const fresh = await record("nine-new");
          if (!fresh.pill?.text.includes("9")) fail("nine-new", `the way back reads ${JSON.stringify(fresh.pill?.text)}`);
          if (fresh.pill && !fresh.pill.faded) fail("nine-new", "the feed's edge under the way back is not faded");

          await page.locator("textarea").first().fill(DRAFT);
          const draft = await record("six-line-draft");
          if (draft.field.lines !== 6) fail("six-line-draft", `the field holds ${draft.field.lines} lines`);

          await control("window.ownSteps.working(true)");
          await page.locator("textarea").first().fill("");
          const working = await record("working");
          if (!working.stop?.beside) fail("working", `Stop is not beside Send (${JSON.stringify(working.stop)})`);

          await page.locator("textarea").first().fill(DRAFT);
          if (!surface.phone) await page.locator("[data-receipts-chip]").click();
          const all = await record("all-at-once");
          if (!all.stop?.beside) fail("all-at-once", "Stop left Send's side with a draft typed");
          if (!surface.phone && !all.list) fail("all-at-once", "the list did not open");

          if (pageErrors.length) fail("page", pageErrors.join(" | "));
        } finally {
          await context.close();
        }
      })));
    } finally {
      await browser.close();
      served.stop();
    }
    const shares = Object.values(readings).flatMap((moments) => Object.values(moments).map((reading) => reading.feedShare));
    if (!ONLY) fs.writeFileSync(path.join(EVIDENCE, "readings.json"), `${JSON.stringify({
      floor: FLOOR,
      surfaces: SURFACES,
      lowestShare: Math.min(...shares),
      failures,
      readings,
    }, null, 2)}\n`);
    expect(failures).toEqual([]);
  }, 900_000);
});

describe("no reply-draft pills on the board conversation pane", () => {
  /*
   * Operator, 2026-10-15: every ask reaches the operator through the decision
   * form, and no reply-draft pill renders under a manager's message. The dock
   * and the phone's seat are covered by the kanban driver's «issue report
   * advisory preview» case; this is the board's own conversation pane, the
   * production BranchPane over an orchestrator's day, at 1440 px and on a
   * 390 px phone, in both languages and both schemes.
   *
   * The fixture answers `/api/log/suggestions` with a set newer than every row,
   * as the retired route did, so a feed that still read drafts would draw them
   * under the latest turn and, scrolled away, beside the way back to the tail.
   * Per moment: zero `[data-reply-suggestions]` and `[data-reply-suggestion]`,
   * zero reads of the route, and the pane itself on screen.
   *
   *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=<chrome> \
   *     bun test src/components/conversation/conversationWindow.browser.test.tsx -t "no reply-draft pills"
   *
   * Frames go to `.artifacts/reply-pills-pane/` (not committed); the
   * measurements to `evidence/reply-pills-pane/readings.json`.
   */
  const OUT = path.resolve(".artifacts/reply-pills-pane");
  const EVIDENCE = path.resolve("evidence/reply-pills-pane");
  const SURFACES = [
    { name: "board-pane-1440", width: 1440, height: 900, phone: false },
    { name: "board-pane-phone-390", width: 390, height: 844, phone: true },
  ] as const;
  const LANGS = ["en", "uk"] as const;
  const SCHEMES = ["light", "dark"] as const;

  interface Reading {
    surface: string; lang: string; scheme: string; moment: "latest-turn" | "scrolled-away";
    /** BranchPane's body is on the page and the dock's conversation is not. */
    pane: boolean;
    pills: number;
    draftReads: number;
    /** How far the feed sits above its end, in px. */
    fromEnd: number;
    overflowX: number;
  }

  browserTest("the pane draws no reply pill at its latest turn or scrolled away, at 1440 and 390 px, en/uk, light/dark", async () => {
    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const readings: Reading[] = [];
    try {
      for (const surface of SURFACES) for (const lang of LANGS) for (const scheme of SCHEMES) {
        const where = `${surface.name}-${lang}-${scheme}`;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=own-message-steps&lang=${lang}&surface=pane&offered-replies=1`,
          { width: surface.width, height: surface.height }, scheme, lang, "reduce", surface.phone);
        const read = async (moment: Reading["moment"]): Promise<Reading> => {
          /* Past the feed's settle and any read a pill row would make on mount. */
          await page.waitForTimeout(700);
          const seen = await page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>("[data-conversation-body] [data-log-feed-scroller]");
            return {
              pane: Boolean(scroller) && !document.querySelector("[data-orchestrator-conversation]"),
              pills: document.querySelectorAll("[data-reply-suggestions], [data-reply-suggestion]").length,
              draftReads: ((window as unknown as { replyDraftReads?: string[] }).replyDraftReads ?? []).length,
              fromEnd: scroller ? Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) : -1,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          });
          await page.screenshot({ path: path.join(OUT, `${where}-${moment}.png`) });
          const reading = { surface: surface.name, lang, scheme, moment, ...seen };
          readings.push(reading);
          return reading;
        };
        try {
          await page.locator("[data-own-message]").first().waitFor({ timeout: 20_000 });
          const latest = await read("latest-turn");
          expect(latest.pane).toBe(true);
          expect(latest.fromEnd).toBeLessThanOrEqual(2);
          expect(latest.pills).toBe(0);

          /* Away from the tail, where the floating row used to follow the operator. */
          await page.locator("[data-conversation-body] [data-log-feed-scroller]").hover();
          await page.mouse.wheel(0, -900);
          const away = await read("scrolled-away");
          expect(away.fromEnd).toBeGreaterThan(200);
          expect(away.pills).toBe(0);
          expect(away.draftReads).toBe(0);
          expect(away.overflowX).toBe(0);
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
      served.stop();
    }
    expect(readings).toHaveLength(SURFACES.length * LANGS.length * SCHEMES.length * 2);
    fs.writeFileSync(path.join(EVIDENCE, "readings.json"), `${JSON.stringify({ surfaces: SURFACES, readings }, null, 2)}\n`);
  }, 600_000);
});

describe("own-message step row", () => {
  /*
   * The row that steps between the operator's own messages
   * (docs/design/own-message-steps.md): a row of its own between the feed and
   * the composer. The fixture's `own-message-steps` case mounts the production
   * pane over an orchestrator's day, with the row (`row=1`) and without it
   * (`row=0`), and the two are driven side by side: every moment is measured
   * in both, so whatever the row changed about the pane is on record. Since
   * the operator's decision of 2026-10-11 the navigator sits in the composer's
   * own row — the desktop's bottom row, the one 44 px row over the field on
   * the phone, which folds away while the operator writes — and the way back
   * to the tail floats at the feed's foot.
   *
   * Per control: a hit-test at its centre and four corners answers with the
   * control itself, its box intersects no other interactive element and no
   * part of the feed's viewport, it is inside the window, and on the phone a
   * button is at least 44 x 44. Per pane: against the pane without the row,
   * the desktop's feed keeps its height and only the bottom row's other
   * controls may narrow; the phone's feed gives up at most the navigator's
   * line, and only what rides on the feed's foot moves with it.
   *
   * Frames go to `.artifacts/own-message-steps/` (not committed); the
   * measurements to `evidence/own-message-steps/row.json`.
   */
  const OUT = path.resolve(".artifacts/own-message-steps");
  const EVIDENCE = path.resolve("evidence/own-message-steps");
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, phone: false, pane: 0, surface: "pane" },
    { name: "desktop-1000", width: 1000, height: 800, phone: false, pane: 0, surface: "pane" },
    /* A board-node-sized pane: the narrowest the desktop draws. */
    { name: "desktop-1000-pane-440", width: 1000, height: 800, phone: false, pane: 440, surface: "pane" },
    /* The orchestrator's conversation in its dock column. */
    { name: "desktop-1000-orchestrator-440", width: 1000, height: 800, phone: false, pane: 440, surface: "orchestrator" },
    { name: "phone-390", width: 390, height: 844, phone: true, pane: 0, surface: "pane" },
  ] as const;
  const LANGS = ["en", "uk"] as const;
  /** The on-screen keyboard's height on a 390 x 844 phone. */
  const KEYBOARD_PX = 336;
  const LOADED_OWN = 7;
  const ALL_OWN = 9;
  /** The navigator's height: the bottom row's 28 px on the desktop, a 44 px
      target on the phone. */
  const NAVIGATOR_PX = { desktop: 28, phone: 44 } as const;
  /** What it costs the feed: nothing on the desktop, whose bottom row is
      there anyway; its own row on the phone, and nothing there while the
      operator writes. */
  const ROW_PX = { desktop: 0, phone: 44 } as const;

  type Box = [x: number, y: number, width: number, height: number];
  interface ControlReading {
    name: string;
    box: Box;
    /** Centre and four corners all answer with the control itself. */
    hit: boolean;
    /** The points that answered with something else, and what. */
    missed: string[];
    /** Other interactive elements whose box intersects this one. */
    overlaps: string[];
    /** Any part of it lies inside the feed's viewport. */
    overFeed: boolean;
    insideWindow: boolean;
  }
  interface Reading {
    controls: ControlReading[];
    probes: Record<string, Box>;
    overflowX: number;
    /** The count as the row prints it; null without the row. */
    count: string | null;
    row: Box | null;
    /** Where the navigator is drawn: the desktop's bottom row, the phone's
        row over the field, or somewhere else. */
    place: "bottom-row" | "over-field" | "elsewhere" | null;
    /** The way back lies over the feed and takes no row of its own. */
    wayBackFloats: boolean | null;
    /** Own messages on the page, and how many of them start at or above the reading line. */
    own: number;
    machine: number;
    /** Where the own message being read sits under the feed's top edge. */
    landedAt: number | null;
    atFeedEnd: boolean;
    /** The agent's answer to that message has started inside the feed's viewport. */
    replyOnScreen: boolean;
    jumpStrips: number;
  }
  interface Moved { probe: string; delta: Box }

  const measure = (page: import("playwright-core").Page, fromEnd: number) => page.evaluate((fromEnd): Reading => {
    const box = (element: Element): [number, number, number, number] => {
      const rect = element.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * 10) / 10) as [number, number, number, number];
    };
    const cut = (a: DOMRect, b: DOMRect) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const shown = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none"
        && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
    };
    const name = (element: Element) => {
      const text = element.getAttribute("aria-label") ?? element.getAttribute("title") ?? element.getAttribute("data-testid")
        ?? element.getAttribute("placeholder") ?? (element.textContent ?? "").trim().slice(0, 28);
      return `${element.tagName.toLowerCase()}:${text}`;
    };
    const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
    const feed = scroller.getBoundingClientRect();
    const controls = Array.from(document.querySelectorAll<HTMLElement>("[data-own-step-control]")).filter(shown);
    const interactive = Array.from(document.querySelectorAll<HTMLElement>(
      'button, a[href], textarea, input, select, summary, [role="button"], [role="menuitem"], [role="menuitemradio"], [tabindex]:not([tabindex="-1"])',
    )).filter(shown);
    const readings = controls.map((control) => {
      const rect = control.getBoundingClientRect();
      /* A rounded corner is not part of the control, so the corner points sit
         just inside the rounding: its own, or that of the navigator in the
         composer's row, which clips its arrows' outer corners. */
      const radius = Math.max(...[control, control.closest<HTMLElement>('[data-own-steps="composer"]')]
        .map((element) => (element ? parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0 : 0)));
      const inset = Math.ceil(radius * 0.3) + 1;
      const points = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + inset, rect.top + inset], [rect.right - inset, rect.top + inset],
        [rect.left + inset, rect.bottom - inset], [rect.right - inset, rect.bottom - inset],
      ] as const;
      return {
        name: control.dataset.ownStepControl!,
        box: box(control),
        hit: points.every(([x, y]) => { const at = document.elementFromPoint(x, y); return at !== null && control.contains(at); }),
        missed: points.flatMap(([x, y], index) => {
          const at = document.elementFromPoint(x, y);
          return at !== null && control.contains(at) ? [] : [`${["centre", "top-left", "top-right", "bottom-left", "bottom-right"][index]}: ${at ? name(at) : "nothing"}`];
        }),
        /* A row scrolled out of the feed is clipped by it, so what counts
           of a control inside the feed is the part the feed shows. */
        overlaps: interactive
          .filter((other) => other !== control && !other.contains(control) && !control.contains(other))
          .filter((other) => {
            const at = other.getBoundingClientRect();
            if (!scroller.contains(other)) return cut(rect, at) > 1;
            const top = Math.max(at.top, feed.top);
            const bottom = Math.min(at.bottom, feed.bottom);
            return bottom > top && cut(rect, new DOMRect(at.left, top, at.width, bottom - top)) > 1;
          })
          .map(name),
        overFeed: cut(rect, feed) > 1,
        insideWindow: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      };
    });

    /* The rest of the pane, by name: its structure, then every interactive
       element outside the feed (rows inside it move with the scroll) and
       outside the step row. */
    const probes: Record<string, [number, number, number, number]> = {};
    const put = (key: string, element: Element | null | undefined) => { if (element && shown(element)) probes[key] = box(element); };
    const header = document.querySelector("[data-mobile2-bar]") ?? document.querySelector("[data-link-path] > header");
    put("header", header);
    put("title", document.querySelector("[data-mobile2-title]") ?? header?.querySelector(".truncate"));
    put("feed", scroller);
    put("jump-strip", document.querySelector("[data-feed-jump-strip]"));
    put("jump-pill", document.querySelector("[data-feed-jump-pill]"));
    const last = scroller.parentElement?.parentElement?.lastElementChild;
    put("turn-status", last === scroller.parentElement || last?.matches("[data-feed-jump-strip]") ? null : last);
    put("composer", document.querySelector('[data-testid="composer-input-unit"]'));
    put("field", document.querySelector("textarea"));
    const seen = new Map<string, number>();
    for (const element of interactive) {
      if (scroller.contains(element) || element.closest("[data-own-steps]") || element.tagName === "TEXTAREA") continue;
      const group = element.closest("[data-mobile2-tools]") ? "tools" : element.closest('[data-testid="composer-options-row"]') ? "row"
        : element.closest('[data-testid="composer-input-unit"]') ? "composer"
        : element.closest("[data-mobile2-bar], [data-link-path] > header") ? "header" : element.closest('[role="dialog"]') ? "sheet" : "control";
      const key = `${group}:${name(element)}`;
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      probes[count > 1 ? `${key} #${count}` : key] = box(element);
    }

    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-own-message]"));
    const current = rows[rows.length - 1 - fromEnd];
    let reply: Element | null = current?.nextElementSibling ?? null;
    while (reply && reply.getAttribute("data-feed-kind") !== "answer") reply = reply.nextElementSibling;
    const replyTop = reply?.getBoundingClientRect().top ?? Infinity;
    const row = document.querySelector("[data-own-steps]");
    const strip = document.querySelector("[data-feed-jump-strip]");
    const pill = strip?.querySelector("[data-feed-jump-pill]")?.getBoundingClientRect();
    return {
      controls: readings,
      probes,
      overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
      count: document.querySelector('[data-own-step-control="count"]')?.textContent ?? null,
      row: row && shown(row) ? box(row) : null,
      place: !row || !shown(row) ? null : row.closest("[data-composer-row-controls]") ? "bottom-row" : row.closest(".fld-over") ? "over-field" : "elsewhere",
      wayBackFloats: strip && pill ? getComputedStyle(strip).position === "absolute" && cut(pill, feed) > 1 : null,
      own: rows.length,
      machine: scroller.querySelectorAll('[data-agent-message]').length,
      landedAt: current ? Math.round(current.getBoundingClientRect().top - feed.top) : null,
      atFeedEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1,
      replyOnScreen: replyTop >= feed.top && replyTop < feed.bottom,
      jumpStrips: document.querySelectorAll("[data-feed-jump-strip]").length,
    };
  }, fromEnd);

  /* The pane without the row has no step of its own, so it is put where the
     pane with the row went: the same own message on the reading line, as a
     reader's scroll, with older history brought the same way. */
  const follow = (page: import("playwright-core").Page, fromEnd: number, own: number, phone: boolean) => page.evaluate(async ({ fromEnd, own, phone }) => {
    const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const asReader = (to: number) => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: to > scroller.scrollTop ? 1 : -1, bubbles: true }));
      if (scroller.scrollTop === to) scroller.dispatchEvent(new Event("scroll"));
      else scroller.scrollTop = to;
    };
    const rows = () => Array.from(scroller.querySelectorAll<HTMLElement>("[data-own-message]"));
    for (const deadline = performance.now() + 6_000; rows().length < own && performance.now() < deadline;) {
      asReader(0);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    const row = rows()[rows().length - 1 - fromEnd];
    if (!row) return;
    for (const until = performance.now() + 600; performance.now() < until;) {
      const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const wanted = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, phone ? Math.floor(top) : Math.round(top - 8)));
      if (Math.abs(wanted - scroller.scrollTop) >= 1) asReader(wanted);
      await frame();
    }
  }, { fromEnd, own, phone });

  const moved = (baseline: Reading, reading: Reading): Moved[] => {
    const out: Moved[] = [];
    for (const probe of new Set([...Object.keys(baseline.probes), ...Object.keys(reading.probes)])) {
      const was = baseline.probes[probe];
      const now = reading.probes[probe];
      if (!was || !now) { out.push({ probe: `${probe} ${was ? "gone" : "new"}`, delta: [0, 0, 0, 0] }); continue; }
      const delta = now.map((value, index) => Math.round((value - was[index]!) * 10) / 10) as Box;
      if (delta.some((value) => Math.abs(value) > 0.5)) out.push({ probe, delta });
    }
    return out;
  };
  /* The record is one file and each case owns its sections of it, so a case
     run alone leaves the other's readings as they were. */
  const writeEvidence = (sections: Record<string, Record<string, unknown>>) => {
    const file = path.join(EVIDENCE, "row.json");
    const kept = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>> : {};
    const all = { ...kept, ...sections };
    fs.mkdirSync(EVIDENCE, { recursive: true });
    fs.writeFileSync(file, `{\n${Object.entries(all).map(([section, moments]) => `  ${JSON.stringify(section)}: {\n${
      Object.entries(moments).map(([moment, reading]) => `    ${JSON.stringify(moment)}: ${JSON.stringify(reading)}`).join(",\n")
    }\n  }`).join(",\n")}\n}\n`);
  };
  const position = (reading: Reading) => Number(reading.count?.split(" / ")[0] ?? NaN);
  const total = (reading: Reading) => Number.parseInt(reading.count?.split(" / ")[1] ?? "", 10);

  browserTest("the row covers nothing and costs the feed its own height, at every width, in both languages", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    const browser = await chromium.connect(server.wsEndpoint());
    const failures: string[] = [];
    const evidence: Record<string, Record<string, unknown>> = {};
    const totals: Record<string, { readings: number; hitTestPasses: number; intersections: number; overFeed: number; outsideWindow: number; underSize: number; undeclaredChanges: number }> = {};
    try {
      await Promise.all(VIEWPORTS.flatMap((viewport) => LANGS.map(async (lang) => {
        const where = `${viewport.name}-${lang}`;
        const query = `case=own-message-steps&lang=${lang}${viewport.pane ? `&pane=${viewport.pane}` : ""}&surface=${viewport.surface}`;
        const size = { width: viewport.width, height: viewport.height };
        const withRow = await openFixture(browser, `${served.base}?${query}&row=1`, size, "dark", lang, "reduce", viewport.phone);
        const without = await openFixture(browser, `${served.base}?${query}&row=0`, size, "dark", lang, "reduce", viewport.phone);
        const page = withRow.page;
        const base = without.page;
        const sum = totals[viewport.name] ??= { readings: 0, hitTestPasses: 0, intersections: 0, overFeed: 0, outsideWindow: 0, underSize: 0, undeclaredChanges: 0 };
        const fail = (moment: string, what: string) => failures.push(`${where} ${moment}: ${what}`);
        const settled = () => page.waitForTimeout(650);
        const cost = viewport.phone ? ROW_PX.phone : ROW_PX.desktop;
        const press = async (direction: -1 | 1) => {
          await page.locator(`[data-own-step-control="${direction < 0 ? "previous" : "next"}"]`).click();
          await settled();
        };
        const record = async (moment: string, fromEnd: number, shot: boolean, writing = false): Promise<Reading> => {
          const reading = await measure(page, fromEnd);
          const baseline = await measure(base, fromEnd);
          /* The pane without the row shows its way back exactly while the
             reader is away from the tail. */
          const away = baseline.jumpStrips > 0;
          /* What the navigator says it changes. On the desktop it takes its
             room in the composer's bottom row from the controls beside it,
             which may narrow but never move up or down, and the feed keeps
             its height. On the phone the row takes its height from the feed,
             and nothing while the operator writes, when it folds away. What
             rides on the feed's foot moves with it. */
          const changes = moved(baseline, reading);
          const feedDelta = changes.find((change) => change.probe === "feed")?.delta ?? [0, 0, 0, 0];
          const undeclared = changes.filter(({ probe, delta }) => {
            if (probe === "feed") return !(viewport.phone && delta[0] === 0 && delta[1] === 0 && delta[2] === 0 && delta[3] < 0 && delta[3] >= -cost - 0.5);
            if (probe.startsWith("row:")) return !(delta[1] === 0 && delta[3] === 0);
            if (!viewport.phone) return true;
            if (/^(jump-strip|jump-pill|turn-status|control:.*)$/.test(probe)) return !(delta[0] === 0 && delta[2] === 0 && delta[3] === 0 && Math.abs(delta[1] - feedDelta[3]) <= 0.5);
            if (probe === "composer" || probe === "field") return !(delta[0] === 0 && delta[2] === 0 && Math.abs(delta[1] + delta[3]) <= 0.5);
            return true;
          });
          for (const change of undeclared) fail(moment, `undeclared change to "${change.probe}" by ${JSON.stringify(change.delta)}`);
          if (moment === "rest" && Math.abs(feedDelta[3] + cost) > 0.5) fail(moment, `the feed gave up ${-feedDelta[3]} px, expected ${cost}`);
          const folded = viewport.phone && writing;
          if (folded) {
            if (changes.length) fail(moment, `the folded row still changes ${changes.map((change) => change.probe).join(", ")}`);
            if (reading.row || reading.controls.length) fail(moment, "the row stands over the field while the operator writes");
          } else {
          const tall = viewport.phone ? NAVIGATOR_PX.phone : NAVIGATOR_PX.desktop;
          if (!reading.row || Math.abs(reading.row[3] - tall) > 0.5) fail(moment, `the navigator is ${reading.row?.[3]} px tall, expected ${tall}`);
          if (reading.place !== (viewport.phone ? "over-field" : "bottom-row")) fail(moment, `the navigator is drawn in ${reading.place}`);
          if (baseline.row) fail(moment, "the pane without the row drew one");
          const buttons = reading.controls.filter((control) => control.name !== "count");
          /* A field under 460 px keeps the two steps and drops the count between them. */
          const counted = viewport.phone || !viewport.pane || viewport.pane >= 480;
          if (buttons.length < 2 || reading.controls.some((control) => control.name === "count") !== counted) fail(moment, "the row does not hold its own controls");
          for (const control of reading.controls) {
            sum.readings += 1;
            if (control.hit) sum.hitTestPasses += 1; else fail(moment, `${control.name} is not what a pointer meets at its centre and corners (${control.missed.join("; ")})`);
            if (control.overlaps.length) { sum.intersections += control.overlaps.length; fail(moment, `${control.name} intersects ${control.overlaps.join(", ")}`); }
            if (control.overFeed) { sum.overFeed += 1; fail(moment, `${control.name} lies over the feed`); }
            if (!control.insideWindow) { sum.outsideWindow += 1; fail(moment, `${control.name} leaves the window`); }
            if (viewport.phone && control.name !== "count" && (control.box[2] < 44 || control.box[3] < 44)) { sum.underSize += 1; fail(moment, `${control.name} is ${control.box[2]} x ${control.box[3]}, under 44 px`); }
          }
          }
          sum.undeclaredChanges += undeclared.length;
          if (reading.overflowX) fail(moment, `the page scrolls sideways by ${reading.overflowX}`);
          if (away && reading.jumpStrips !== 1) fail(moment, "the way back is gone");
          if (away && !reading.wayBackFloats) fail(moment, "the way back takes a row of its own");
          (evidence[where] ??= {})[moment] = { count: reading.count, row: reading.row, place: reading.place, controls: reading.controls, changedAgainstNoRow: changes };
          if (shot) {
            await page.screenshot({ path: path.join(OUT, `${where}-${moment}.png`) });
            await base.screenshot({ path: path.join(OUT, `${where}-${moment}-no-row.png`) });
          }
          return reading;
        };
        try {
          for (const each of [page, base]) {
            await each.locator("[data-own-message]").first().waitFor();
            await each.waitForTimeout(650);
          }

          /* At rest: the tail, nothing typed. Only what the operator typed is
             counted; wakes, notices and pipeline messages are relay cards. */
          const rest = await record("rest", 0, true);
          expect(rest.own).toBe(LOADED_OWN);
          expect(rest.machine).toBeGreaterThanOrEqual(20);
          expect(rest.count).toBe(`${LOADED_OWN} / ${LOADED_OWN}+`);
          expect(await page.locator('[data-own-step-control="next"]').isDisabled()).toBe(true);

          /* Three steps back: the message stepped to is at the top of the feed
             and its answer is under it. */
          await press(-1); await press(-1); await press(-1);
          let now = await measure(page, 0);
          let fromEnd = total(now) - position(now);
          await follow(base, fromEnd, now.own, viewport.phone);
          const stepped = await record("stepped", fromEnd, true);
          /* From the tail the first step goes to the message the reply on
             screen answers, which is the last one unless it is still in view. */
          expect([LOADED_OWN - 3, LOADED_OWN - 2]).toContain(position(stepped));
          expect(stepped.count).toBe(`${position(stepped)} / ${LOADED_OWN}+`);
          const lands = viewport.phone ? 0 : 8;
          if (stepped.landedAt === null || Math.abs(stepped.landedAt - lands) > 2) fail("stepped", `the message landed ${stepped.landedAt}px under the feed's top`);
          if (!stepped.replyOnScreen) fail("stepped", "the reply to the message is not on screen");
          /* The phone's feed moves itself to a row boundary after a reader's
             scroll (#1978); a landing it accepts is still there later. */
          await page.waitForTimeout(900);
          const rested = await measure(page, fromEnd);
          if (rested.landedAt !== stepped.landedAt) fail("stepped", `the feed moved the landed message from ${stepped.landedAt}px to ${rested.landedAt}px`);

          /* A draft of several lines; on the phone, the keyboard up as well. */
          for (const each of [page, base]) await each.locator("textarea").first().fill("one\ntwo\nthree\nfour\nfive\nsix");
          await page.waitForTimeout(300);
          await record("six-line-draft", fromEnd, true, true);
          if (viewport.phone) {
            for (const each of [page, base]) await each.evaluate((px) => (window as unknown as { ownSteps: { keyboard: (px: number) => void } }).ownSteps.keyboard(px), KEYBOARD_PX);
            await page.waitForTimeout(300);
            await record("keyboard", fromEnd, true, true);
            for (const each of [page, base]) await each.evaluate(() => (window as unknown as { ownSteps: { keyboard: (px: number) => void } }).ownSteps.keyboard(0));
          }
          for (const each of [page, base]) {
            await each.locator("textarea").first().fill("");
            await each.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          }
          await page.waitForTimeout(300);

          /* A step forward comes back to where the count says, and the keys
             do what the buttons do, from inside the composer too. */
          await press(1);
          now = await measure(page, 0);
          if (position(now) !== position(stepped) + 1) fail("forward", `position ${position(now)} after ${position(stepped)}`);
          const draft = "one\ntwo\nthree\nfour\nfive\nsix";
          await page.locator("textarea").first().fill(draft);
          await page.locator("textarea").first().evaluate((field) => { (field as HTMLTextAreaElement).setSelectionRange(5, 5); });
          await page.locator("textarea").first().focus();
          await page.keyboard.press("Alt+ArrowUp");
          await settled();
          now = await measure(page, 0);
          if (position(now) !== position(stepped)) fail("keys", `Alt+ArrowUp left the position at ${position(now)}`);
          await page.keyboard.press("Alt+ArrowDown");
          await settled();
          now = await measure(page, 0);
          if (position(now) !== position(stepped) + 1) fail("keys", `Alt+ArrowDown left the position at ${position(now)}`);
          expect(await page.locator("textarea").first().inputValue()).toBe(draft);
          expect(await page.locator("textarea").first().evaluate((field) => {
            const input = field as HTMLTextAreaElement;
            return [input.selectionStart, input.selectionEnd, document.activeElement === input];
          })).toEqual([5, 5, true]);
          await page.locator("textarea").first().fill("");
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

          /* All the way back. A step back from the oldest loaded message asks
             the feed for the page before it and finishes there, so the walk
             ends on the conversation's first own message with the count no
             longer open-ended and nothing left to step back to. */
          for (let presses = 0; presses < ALL_OWN + 2; presses += 1) {
            if (await page.locator('[data-own-step-control="previous"]').isDisabled()) break;
            await press(-1);
          }
          now = await measure(page, 0);
          fromEnd = total(now) - position(now);
          await follow(base, fromEnd, ALL_OWN, viewport.phone);
          const oldest = await record("oldest", fromEnd, true);
          expect(oldest.count).toBe(`1 / ${ALL_OWN}`);
          expect(oldest.own).toBe(ALL_OWN);
          if (!oldest.replyOnScreen) fail("oldest", "the reply to the message is not on screen");
          if (oldest.landedAt === null || Math.abs(oldest.landedAt - lands) > 2) fail("oldest", `the message landed ${oldest.landedAt}px under the feed's top`);
          expect(await page.locator('[data-own-step-control="previous"]').isDisabled()).toBe(true);

          /* The way back, floating at the feed's foot, returns to the tail. */
          await page.locator('button:has([data-feed-jump-pill])').click();
          await settled();
          const tail = await measure(page, 0);
          if (await page.locator("[data-feed-jump-pill]").count()) fail("tail", "the way back did not reach the tail");
          expect(tail.count).toBe(`${ALL_OWN} / ${ALL_OWN}`);
          expect([...withRow.pageErrors, ...without.pageErrors]).toEqual([]);
        } finally {
          await withRow.context.close();
          await without.context.close();
        }
      })));

      /* Fewer than two own messages: nothing to step between, so no row. */
      for (const own of [1, 2] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=own-message-steps&own=${own}`, { width: 1440, height: 900 }, "dark", "en", "reduce");
        try {
          await page.locator("[data-own-message]").first().waitFor();
          await page.waitForTimeout(650);
          expect(await page.locator("[data-own-message]").count()).toBe(own);
          expect(await page.locator("[data-own-steps]").count()).toBe(own === 2 ? 1 : 0);
          (evidence["own-messages"] ??= {})[String(own)] = { row: own === 2 };
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      writeEvidence({ totals, ...evidence });
      expect(failures).toEqual([]);
    } finally {
      await browser.close(); await server.close(); served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* Recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 1_800_000);

  type Page = import("playwright-core").Page;
  type Controls = { arrive: (kind: "work" | "replies" | "turn" | "voice", count: number) => void };
  const arrive = (page: Page, kind: "work" | "replies" | "turn" | "voice", count: number) =>
    page.evaluate(({ kind, count }) => (window as unknown as { ownSteps: Controls }).ownSteps.arrive(kind, count), { kind, count });
  const countOf = (page: Page) => page.locator('[data-own-step-control="count"]').textContent({ timeout: 1_000 }).catch(() => null);
  /** Where the feed is: how far from its end, whether it shows its way back,
      and where the own message being read starts under its top edge. */
  const place = (page: Page) => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
    const feed = scroller.getBoundingClientRect();
    const count = document.querySelector('[data-own-step-control="count"]')?.textContent ?? null;
    const own = Array.from(scroller.querySelectorAll<HTMLElement>("[data-own-message]"));
    const nearest = own.map((row) => Math.round(row.getBoundingClientRect().top - feed.top)).sort((a, b) => Math.abs(a) - Math.abs(b))[0] ?? null;
    return {
      count,
      row: document.querySelectorAll("[data-own-steps]").length,
      toEnd: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
      wayBack: document.querySelectorAll("[data-feed-jump-pill]").length,
      nextDisabled: document.querySelector<HTMLButtonElement>('[data-own-step-control="next"]')?.disabled ?? null,
      nearestOwnTop: nearest,
    };
  });

  browserTest("empty steps return an untouched tail and its last visible own message", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    const browser = await chromium.connect(server.wsEndpoint());
    const evidence: Record<string, Record<string, unknown>> = {};
    try {
      for (const size of [
        { name: "desktop-1440", width: 1440, height: 900, phone: false },
        { name: "phone-390", width: 390, height: 844, phone: true },
      ]) for (const lang of LANGS) for (const turns of [1, 2]) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=own-message-steps&lang=${lang}&own=0&trailing=150&tailOnly=1&row=1`, size, "dark", lang, "reduce", size.phone);
        try {
          await page.locator("[data-log-feed-scroller]").waitFor();
          for (let turn = 0; turn < turns; turn += 1) await arrive(page, "turn", 1);
          await page.locator('[data-own-step-control="previous"]').waitFor();
          await page.waitForTimeout(650);
          const before = await place(page);
          expect(before.count).toBe(`${turns} / ${turns}+`);
          const previous = page.locator('[data-own-step-control="previous"]');
          if (size.phone) await previous.tap(); else await previous.click();
          await page.waitForTimeout(650);
          const after = await place(page);
          expect(after.wayBack).toBe(0);
          /* A followed phone feed rests a cut row's height short of its end, over the blank under the last row (`tailPlan`). */
          expect(after.toEnd).toBeLessThanOrEqual(size.phone ? 40 : 0);
          expect(after.count).toBe(turns === 1 ? null : "2 / 2");
          if (turns === 2) {
            expect(await previous.isDisabled()).toBe(true);
            expect(after.nextDisabled).toBe(true);
            if (!size.phone) expect(await page.evaluate(() => document.activeElement?.hasAttribute("data-own-steps"))).toBe(true);
          }
          await arrive(page, "replies", 6);
          await page.waitForTimeout(650);
          const replies = await place(page);
          expect(replies.toEnd).toBeLessThanOrEqual(size.phone ? 40 : 0);
          expect(replies.wayBack).toBe(0);
          evidence[`empty-step-${size.name}-${lang}-${turns}`] = { before, after, replies };
          await page.screenshot({ path: path.join(OUT, `empty-step-${size.name}-${lang}-${turns}.png`) });
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      /* A slow page need not produce another revision before the deadline.
         On the phone also exercise the long reply interval under CPU 4x. */
      for (const size of [
        { name: "desktop-1440", width: 1440, height: 900, phone: false },
        { name: "phone-390", width: 390, height: 844, phone: true },
      ]) {
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=own-message-steps&own=0&trailing=${size.phone ? 4000 : 150}&tailOnly=1&older=30000`, size, "dark", "en", "reduce", size.phone);
        try {
          if (size.phone) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
          await page.locator('[data-own-step-control="previous"]').waitFor();
          await page.waitForTimeout(650);
          const previous = page.locator('[data-own-step-control="previous"]');
          if (size.phone) await previous.tap(); else await previous.click();
          await page.waitForTimeout(100);
          /* Shortcuts from a control inside the scroller must retain the
             original tail ownership through a repeat and a disabled direction. */
          await page.locator("[data-log-feed-scroller] button").last().focus();
          expect(await page.evaluate(() => document.querySelector("[data-log-feed-scroller]")!.contains(document.activeElement))).toBe(true);
          await page.keyboard.press("Alt+ArrowUp");
          await page.keyboard.press("Alt+ArrowDown");
          const waitStarted = await page.evaluate(() => performance.now());
          await page.waitForTimeout(18_000);
          /* CPU throttling can leave a commit in flight when the timer is
             due. Read the settled result; it must arrive within the review's
             forty-second observation window even through that long frame. */
          await page.waitForFunction(() => !document.querySelector("[data-feed-jump-pill]"), undefined, { timeout: 20_000 });
          await page.waitForTimeout(650);
          const expired = await place(page);
          const restoredAfterMs = Math.round(await page.evaluate(() => performance.now()) - waitStarted);
          expect(restoredAfterMs).toBeLessThanOrEqual(40_000);
          evidence[`empty-step-deadline-${size.name}`] = { expired, restoredAfterMs };
          writeEvidence(evidence);
          await page.screenshot({ path: path.join(OUT, `empty-step-deadline-${size.name}.png`) });
          expect({ scenario: size.name, ...expired }).toMatchObject({ wayBack: 0, toEnd: 0 });
          await arrive(page, "replies", 6);
          await page.waitForTimeout(1000);
          const replies = await place(page);
          expect(replies.wayBack).toBe(0);
          expect(replies.toEnd).toBeLessThanOrEqual(size.phone ? 40 : 0);
          evidence[`empty-step-deadline-${size.name}`] = { expired, restoredAfterMs, replies };
          if (size.phone) {
            await page.waitForTimeout(13_000);
            const latePage = await place(page);
            expect(latePage.wayBack).toBe(0);
            expect(latePage.toEnd).toBeLessThanOrEqual(40);
            evidence[`empty-step-deadline-${size.name}`] = { expired, restoredAfterMs, replies, latePage };
          }
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      writeEvidence(evidence);
    } finally {
      await browser.close(); await server.close(); served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* Recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 120_000);

  browserTest("the row holds through a long turn, a way back mid-step, the phone's resting tail and arriving rows", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    const browser = await chromium.connect(server.wsEndpoint());
    const failures: string[] = [];
    const evidence: Record<string, Record<string, unknown>> = {};
    const SIZES = [
      { name: "desktop-1440", width: 1440, height: 900, phone: false },
      { name: "phone-390", width: 390, height: 844, phone: true },
    ] as const;
    try {
      const open = (query: string, size: { width: number; height: number }, lang: "en" | "uk", phone: boolean) =>
        openFixture(browser!, `${served.base}?case=own-message-steps&lang=${lang}${query}`, size, "dark", lang, "reduce", phone);
      const ready = async (page: Page) => {
        await page.locator("[data-own-message]").first().waitFor();
        await page.waitForTimeout(650);
      };
      const previous = (page: Page) => page.locator('[data-own-step-control="previous"]');

      /* A long turn of the agent's after the last own message: the page shows
         the last rows of what is loaded, so every own message slides off it.
         The row stays, its total does not shrink while the reader is at the
         tail, and the walk back reaches every own message in turn, by the
         button and by the key. */
      for (const size of SIZES) {
        const where = `long-turn-${size.name}`;
        const { context, page, pageErrors } = await open("", size, "en", size.phone);
        const fail = (what: string) => failures.push(`${where}: ${what}`);
        try {
          await ready(page);
          const atTail: unknown[] = [];
          let onPage = LOADED_OWN;
          for (let chunk = 1; chunk <= 30 && onPage > 0; chunk += 1) {
            await arrive(page, "work", 20);
            await page.waitForTimeout(350);
            const now = await place(page);
            onPage = await page.locator("[data-own-message]").count();
            atTail.push({ calls: chunk * 20, count: now.count, ownOnPage: onPage });
            if (now.row !== 1) fail(`no row after ${chunk * 20} tool calls`);
            if (now.count !== `${LOADED_OWN} / ${LOADED_OWN}+`) fail(`count ${now.count} after ${chunk * 20} tool calls`);
            if (now.wayBack) fail("the feed left its tail while rows arrived");
          }
          if (onPage !== 0) fail("the long turn did not push every own message off the page");
          await page.screenshot({ path: path.join(OUT, `${where}-tail.png`) });
          /* Each step lands on the own message before: the ninth, the eighth
             and so on to the first. The feed brings older history as the
             reader nears the top, so the total opens up along the way. */
          const lands = size.phone ? 0 : 8;
          const walk: (string | null)[] = [];
          for (let fromEnd = 0; fromEnd < ALL_OWN; fromEnd += 1) {
            if (fromEnd % 2 && !size.phone) {
              await page.locator("textarea").first().focus();
              await page.keyboard.press("Alt+ArrowUp");
            } else await previous(page).click();
            await page.waitForFunction(({ fromEnd, lands }) => {
              const [at, of] = (document.querySelector('[data-own-step-control="count"]')?.textContent ?? "").split(" / ");
              const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
              const top = scroller.getBoundingClientRect().top;
              return Number.parseInt(of ?? "", 10) - Number(at) === fromEnd
                && Array.from(scroller.querySelectorAll("[data-own-message]")).some((row) => Math.abs(row.getBoundingClientRect().top - top - lands) <= 2);
            }, { fromEnd, lands }, { timeout: 8_000 }).catch(() => undefined);
            await page.waitForTimeout(650);
            const now = await place(page);
            walk.push(now.count);
            const [at, of] = (now.count ?? "").split(" / ");
            if (Number.parseInt(of ?? "", 10) - Number(at) !== fromEnd) fail(`step ${fromEnd + 1} shows ${now.count}`);
            if (now.nearestOwnTop === null || Math.abs(now.nearestOwnTop - lands) > 2) fail(`step ${fromEnd + 1} landed ${now.nearestOwnTop}px under the feed's top`);
          }
          if (walk.at(-1) !== `1 / ${ALL_OWN}`) fail(`the walk ended on ${walk.at(-1)}`);
          if (!await previous(page).isDisabled()) fail("a step back is still offered on the first own message");
          evidence[where] = { "at-tail": atTail, "walk-back": walk };
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      /* The way back to the tail, pressed while a step is still landing and
         while a step is waiting for an older page that takes three seconds. */
      for (const size of SIZES) {
        const where = `way-back-${size.name}`;
        const record: Record<string, unknown> = {};
        const pill = (page: Page) => page.locator("button:has([data-feed-jump-pill])");
        for (const pause of [60, 250]) {
          const { context, page, pageErrors } = await open("", size, "en", size.phone);
          try {
            await ready(page);
            await previous(page).click(); await page.waitForTimeout(650);
            await previous(page).click(); await page.waitForTimeout(650);
            await previous(page).click();
            await page.waitForTimeout(pause);
            await pill(page).click();
            await page.waitForTimeout(1_200);
            const soon = await place(page);
            await page.waitForTimeout(2_800);
            const later = await place(page);
            record[`mid-landing-${pause}ms`] = { soon, later };
            for (const [when, now] of [["1.2 s", soon], ["4 s", later]] as const) {
              if (now.wayBack) failures.push(`${where} ${pause} ms: the way back is still offered after ${when}, ${now.toEnd}px from the end at ${now.count}`);
              if (now.count !== `${LOADED_OWN} / ${LOADED_OWN}+`) failures.push(`${where} ${pause} ms: count ${now.count} after ${when}`);
            }
            expect(pageErrors).toEqual([]);
          } finally {
            await context.close();
          }
        }
        const { context, page, pageErrors } = await open("&older=3000", size, "en", size.phone);
        try {
          await ready(page);
          for (let presses = 0; presses < LOADED_OWN + 1 && await countOf(page) !== `1 / ${LOADED_OWN}+`; presses += 1) {
            await previous(page).click();
            await page.waitForTimeout(650);
          }
          expect(await countOf(page)).toBe(`1 / ${LOADED_OWN}+`);
          await previous(page).click();
          await page.waitForTimeout(700);
          await pill(page).click();
          await page.waitForTimeout(1_200);
          const soon = await place(page);
          await page.waitForTimeout(2_800);
          const later = await place(page);
          record["waiting-for-older-page"] = { soon, later };
          for (const [when, now] of [["1.2 s", soon], ["4 s", later]] as const) {
            if (now.wayBack) failures.push(`${where} older page: the way back is still offered after ${when}, ${now.toEnd}px from the end at ${now.count}`);
          }
          if (later.count !== `${ALL_OWN} / ${ALL_OWN}`) failures.push(`${where} older page: count ${later.count} once the page arrived`);
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
        evidence[where] = record;
      }

      /* #1978: a phone feed that follows the tail rests with a row starting
         at its top edge, up to a row short of the very end. While it holds
         the tail the count names the last own message on screen and there is
         no next, whatever the height. */
      for (const lang of LANGS) {
        const record: Record<string, unknown> = {};
        for (let height = 780; height <= 900; height += 10) {
          const { context, page, pageErrors } = await open("", { width: 390, height }, lang, true);
          try {
            await ready(page);
            await arrive(page, "turn", 1);
            await page.waitForTimeout(900);
            const now = await place(page);
            record[String(height)] = { toEnd: now.toEnd, count: now.count, nextDisabled: now.nextDisabled, wayBack: now.wayBack };
            const wanted = `${LOADED_OWN + 1} / ${LOADED_OWN + 1}+`;
            if (now.wayBack) failures.push(`phone-tail-${lang} ${height}: the feed is not holding its tail`);
            if (now.count !== wanted) failures.push(`phone-tail-${lang} ${height}: count ${now.count}, ${now.toEnd}px from the end`);
            if (!now.nextDisabled) failures.push(`phone-tail-${lang} ${height}: a next is offered at the tail`);
            expect(pageErrors).toEqual([]);
          } finally {
            await context.close();
          }
        }
        evidence[`phone-tail-390-${lang}`] = record;
      }

      /* New rows while the reader is away from the tail, on the phone: the
         way back floats at the feed's bottom right as a 44 px target, says
         how many rows arrived, and keeps its arrow whole whatever the count. */
      for (const lang of LANGS) {
        const where = `phone-390-${lang}`;
        const { context, page, pageErrors } = await open("", { width: 390, height: 844 }, lang, true);
        const record: Record<string, unknown> = {};
        try {
          await ready(page);
          await previous(page).click();
          await page.waitForTimeout(650);
          let arrived = 0;
          for (const wanted of [0, 2, 12, 112, 1112]) {
            if (wanted > arrived) {
              await arrive(page, "replies", wanted - arrived);
              arrived = wanted;
              await page.waitForTimeout(wanted > 200 ? 1_500 : 500);
            }
            const reading = await measure(page, 0);
            const cell = await page.evaluate(() => {
              const pill = document.querySelector<HTMLElement>("[data-feed-jump-strip] [data-feed-jump-pill]");
              const button = pill?.closest("button");
              if (!pill || !button) return null;
              const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
              const round = (rect: DOMRect) => [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * 10) / 10);
              const cut = (a: DOMRect, b: DOMRect) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
              const arrow = pill.querySelector("svg")!.getBoundingClientRect();
              const box = pill.getBoundingClientRect();
              const target = button.getBoundingClientRect();
              const inside = (rect: DOMRect) => rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5;
              const points = [
                [target.left + target.width / 2, target.top + target.height / 2],
                [target.left + 2, target.top + 2], [target.right - 2, target.top + 2],
                [target.left + 2, target.bottom - 2], [target.right - 2, target.bottom - 2],
              ] as const;
              /* What it may never lie over: the controls outside the feed it floats in. */
              const others = Array.from(document.querySelectorAll<HTMLElement>('button, a[href], textarea, input, select, summary, [role="button"], [tabindex]:not([tabindex="-1"])'))
                .filter((other) => other !== button && !button.contains(other) && !scroller.contains(other) && other.getBoundingClientRect().width > 0)
                .filter((other) => cut(target, other.getBoundingClientRect()) > 1)
                .map((other) => `${other.tagName.toLowerCase()}:${other.getAttribute("aria-label") ?? (other.textContent ?? "").trim().slice(0, 28)}`);
              return {
                label: (pill.textContent ?? "").trim(),
                pill: round(box),
                target: round(target),
                arrow: round(arrow),
                arrowInside: inside(arrow),
                textFits: pill.scrollWidth <= pill.clientWidth + 1,
                hit: points.every(([x, y]) => { const at = document.elementFromPoint(x, y); return at !== null && button.contains(at); }),
                overlaps: others,
                insideWindow: target.left >= 0 && target.top >= 0 && target.right <= innerWidth && target.bottom <= innerHeight,
              };
            });
            const moment = `new-rows-${wanted}`;
            record[moment] = { cell, overflowX: reading.overflowX, count: reading.count };
            const fail = (what: string) => failures.push(`${where} ${moment}: ${what}`);
            if (!cell) { fail("the way back is gone"); continue; }
            if (wanted ? !cell.label.includes(String(wanted)) : /\d/.test(cell.label)) fail(`the way back says "${cell.label}"`);
            if (Math.abs(cell.arrow[2]! - 14) > 0.5 || Math.abs(cell.arrow[3]! - 14) > 0.5 || !cell.arrowInside) fail(`the arrow is ${cell.arrow[2]} x ${cell.arrow[3]}`);
            if (!cell.textFits) fail("the count leaves the pill");
            if (cell.target[2]! < 44 || cell.target[3]! < 44) fail(`the way back is ${cell.target[2]} x ${cell.target[3]}`);
            if (!cell.hit) fail("the way back is not what a pointer meets");
            if (cell.overlaps.length) fail(`the way back intersects ${cell.overlaps.join(", ")}`);
            if (!cell.insideWindow) fail("the way back leaves the window");
            for (const control of reading.controls) if (control.overlaps.length) fail(`${control.name} intersects ${control.overlaps.join(", ")}`);
            if (reading.overflowX) fail(`the page scrolls sideways by ${reading.overflowX}`);
            if (wanted === 12 || wanted === 1112) await page.screenshot({ path: path.join(OUT, `${where}-${moment}.png`) });
          }
          expect(pageErrors).toEqual([]);
        } finally {
          await context.close();
        }
        evidence[`${where}-new-rows`] = record;
      }

      writeEvidence(evidence);
      expect(failures).toEqual([]);
    } finally {
      await browser.close(); await server.close(); served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* Recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 900_000);

  browserTest("late senders, older history under append and voice turns are own-message steps", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    const browser = await chromium.connect(server.wsEndpoint());
    const evidence: Record<string, Record<string, unknown>> = {};
    const failures: string[] = [];
    const sizes = [
      { name: "desktop", width: 1440, height: 900, phone: false },
      { name: "phone", width: 390, height: 844, phone: true },
    ];
    try {
      for (const size of sizes) {
        const open = (query: string) => openFixture(browser, `${served.base}?case=own-message-steps${query}`, size, "dark", "en", "reduce", size.phone);
        const lands = size.phone ? 0 : 8;
        /* Every loaded record counts toward pending, even above the first
           sixty rows or above the page. A partial answer keeps waiting. */
        for (const scenario of ["visible", "above-page", "partial", "full"]) {
          const query = `&engine=claude&ledger=${scenario === "partial" ? 200 : 2500}&trailing=${scenario === "above-page" ? 400 : 100}${scenario === "partial" ? "&partial=1" : ""}${scenario === "full" ? "&full=1" : ""}`;
          const { context, page, pageErrors } = await open(query);
          const samples: unknown[] = [];
          try {
            for (let sample = 0; sample < 8; sample += 1) {
              await page.waitForTimeout(250);
              const now = await place(page);
              samples.push(now);
              if (now.count !== null) failures.push(`${size.name} ${scenario}: premature count ${now.count}`);
            }
            if (scenario === "partial") {
              const own = await page.locator("[data-own-message]").count();
              if (own < 2) failures.push(`${size.name} partial: no resolved bubbles to exercise the count`);
              await page.evaluate(() => (window as unknown as { ownSteps: { settleSenders(): void } }).ownSteps.settleSenders());
            }
            const wanted = scenario === "full" ? "9 / 9" : "7 / 7+";
            await page.waitForFunction((wanted) => document.querySelector('[data-own-step-control="count"]')?.textContent === wanted, wanted, { timeout: 8000 }).catch(() => undefined);
            const after = await place(page);
            if (after.count !== wanted) failures.push(`${size.name} ${scenario}: settled count ${after.count}`);
            evidence[`senders-${size.name}-${scenario}`] = { samples, after };
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
        /* From a tail with no own rows, release the cap before asking for
           history. Appending during the load must retain the reply. */
        for (const engine of ["codex", "claude"]) {
          const { context, page, pageErrors } = await open(`&engine=${engine}&tailOnly=1&trailing=150&cap=150&older=600&ledger=300`);
          try {
            await page.locator('[data-own-step-control="previous"]').waitFor();
            await page.waitForTimeout(650);
            await page.locator('[data-own-step-control="previous"]').click();
            await page.waitForTimeout(60);
            const immediately = await place(page);
            if (immediately.wayBack !== 1) failures.push(`${size.name} ${engine}: no way back before the older page`);
            for (let append = 0; append < 6; append += 1) {
              // The cap fixture's records are Codex arrivals; exercise the
              // real append boundary on Codex and the ledger boundary on Claude.
              if (engine === "codex") await arrive(page, "replies", 1);
              await page.waitForTimeout(250);
            }
            await page.waitForTimeout(800);
            const after = await place(page);
            if (after.count !== "9 / 9") failures.push(`${size.name} ${engine}: older count ${after.count}`);
            if (after.nearestOwnTop === null || Math.abs(after.nearestOwnTop - lands) > 2) failures.push(`${size.name} ${engine}: first press landed ${after.nearestOwnTop}`);
            const reply = await page.evaluate(() => {
              const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-own-message]"));
              const last = rows.at(-1);
              let reply = last?.nextElementSibling;
              while (reply && !reply.matches('[data-feed-kind="answer"]')) reply = reply.nextElementSibling;
              return reply?.textContent ?? "";
            });
            if (!reply.includes("Agreed: the search lane merges as soon as the browser check passes")) failures.push(`${size.name} ${engine}: the answer was trimmed: ${reply.slice(0, 80)}`);
            evidence[`older-${size.name}-${engine}`] = { immediately, after, reply };
            await page.screenshot({ path: path.join(OUT, `older-${size.name}-${engine}.png`) });
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
        const { context, page, pageErrors } = await open("");
        try {
          await page.locator("[data-own-message]").first().waitFor();
          await page.waitForTimeout(650);
          await arrive(page, "voice", 1);
          await arrive(page, "replies", 20);
          await page.waitForTimeout(650);
          const voice = page.locator("[data-own-message]:has([data-spoken])");
          if (await voice.getAttribute("data-own-message") === null) failures.push(`${size.name}: voice has no own-message marker`);
          const atTail = await place(page);
          if (atTail.count !== "8 / 8+") failures.push(`${size.name}: voice count ${atTail.count}`);
          await page.locator('[data-own-step-control="previous"]').click();
          await page.waitForTimeout(900);
          const after = await place(page);
          const voiceTop = await voice.evaluate((row) => row.getBoundingClientRect().top - document.querySelector("[data-log-feed-scroller]")!.getBoundingClientRect().top);
          if (Math.abs(voiceTop - lands) > 2) failures.push(`${size.name}: voice landed ${voiceTop}`);
          await page.screenshot({ path: path.join(OUT, `voice-${size.name}.png`) });
          await page.locator('button:has([data-feed-jump-pill])').click();
          await arrive(page, "work", 600);
          await page.waitForTimeout(1000);
          const abovePage = await place(page);
          if (await voice.count() !== 0) failures.push(`${size.name}: voice did not move above the page`);
          if (abovePage.count !== "8 / 8+") failures.push(`${size.name}: voice above-page count ${abovePage.count}`);
          evidence[`voice-${size.name}`] = { atTail, after, voiceTop, abovePage };
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      writeEvidence(evidence);
      expect(failures).toEqual([]);
    } finally {
      await browser.close();
      await server.close();
      served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* The recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 180_000);


  browserTest("long phone counts keep every control clear in both languages", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    const browser = await chromium.connect(server.wsEndpoint());
    const evidence: Record<string, Record<string, unknown>> = {};
    try {
      for (const days of [25, 112]) for (const lang of LANGS) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=own-message-steps&days=${days}&lang=${lang}`, { width: 390, height: 844 }, "dark", lang, "reduce", true);
        const readings: Record<string, unknown> = {};
        try {
          await page.locator("[data-own-message]").first().waitFor();
          await page.waitForTimeout(900);
          for (const moment of ["rest", "stepped", "draft", "keyboard"]) {
            if (moment === "stepped") await page.locator('[data-own-step-control="previous"]').click();
            if (moment === "draft") await page.locator("textarea").first().fill("one\ntwo\nthree\nfour\nfive\nsix");
            if (moment === "keyboard") await page.evaluate((px) => (window as unknown as { ownSteps: { keyboard(px: number): void } }).ownSteps.keyboard(px), KEYBOARD_PX);
            await page.waitForTimeout(650);
            const reading = await measure(page, 0);
            readings[moment] = reading;
            if (moment === "draft" || moment === "keyboard") {
              /* The row folds away while the operator writes. */
              expect(reading.row).toBeNull();
              expect(reading.controls).toEqual([]);
              expect(reading.overflowX).toBe(0);
              continue;
            }
            expect(reading.count?.split(" / ")[1]).toBe(String(days * ALL_OWN));
            expect(reading.row?.[3]).toBe(NAVIGATOR_PX.phone);
            expect(reading.place).toBe("over-field");
            expect(reading.overflowX).toBe(0);
            if (moment !== "rest") expect(reading.jumpStrips).toBe(1);
            for (const control of reading.controls) {
              expect(control.hit).toBe(true);
              expect(control.overlaps).toEqual([]);
              expect(control.overFeed).toBe(false);
              expect(control.insideWindow).toBe(true);
              if (control.name !== "count") {
                expect(control.box[2]).toBeGreaterThanOrEqual(44);
                expect(control.box[3]).toBeGreaterThanOrEqual(44);
              }
            }
            /* The count and each arrow's glyph stay inside the navigator's own boxes. */
            const labelsFit = await page.evaluate(() => {
              const within = (inner: DOMRect, outer: DOMRect) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
              const navigator = document.querySelector<HTMLElement>("[data-own-steps]")!;
              const count = navigator.querySelector<HTMLElement>('[data-own-step-control="count"]')!;
              return within(count.getBoundingClientRect(), navigator.getBoundingClientRect())
                && Array.from(navigator.querySelectorAll<HTMLButtonElement>('[data-own-step-control="previous"], [data-own-step-control="next"]'))
                  .every((button) => within(button.querySelector("svg")!.getBoundingClientRect(), button.getBoundingClientRect()));
            });
            expect(labelsFit).toBe(true);
            if (moment === "stepped") await page.screenshot({ path: path.join(OUT, `long-count-phone-${days}-${lang}.png`) });
          }
          evidence[`long-count-phone-${days}-${lang}`] = readings;
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      writeEvidence(evidence);
    } finally {
      await browser.close(); await server.close(); served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* Recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 120_000);

});

describe("image viewers: pinch, pan and the right click", () => {
  /*
   * The file preview's image pane and the fullscreen viewer under real input:
   * a mouse at 1280 px and two fingers at 390 px (CDP `Input.dispatchTouchEvent`,
   * so the viewer's `touch-action` meets Chromium's own gesture recognizer).
   * Every step reads the picture's box, and a step that leaves it somewhere
   * the operator did not put it is a failure.
   *
   * Headless Chromium draws no context menu, so the menu is played the way a
   * desktop delivers it: the press of the button, no release (the menu takes
   * it), then the pointer moving with no button held.
   *
   *   IMAGE_VIEWER_STAMP=before records the readings and asserts nothing, for
   *   a run against the viewers as they were. Frames go to
   *   `IMAGE_VIEWER_PNG_DIR` (default `.artifacts/image-viewer/`), readings to
   *   `evidence/image-viewer/<stamp>.json`.
   */

  const STAMP = process.env.IMAGE_VIEWER_STAMP === "before" ? "before" : "after";
  const OUT = path.resolve(process.env.IMAGE_VIEWER_PNG_DIR ?? ".artifacts/image-viewer");
  const EVIDENCE = path.resolve("evidence/image-viewer");
  const VIEWERS = ["pane", "fullscreen"] as const;
  type ViewerName = (typeof VIEWERS)[number];
  type Page = Awaited<ReturnType<typeof openFixture>>["page"];
  const PICTURE: Record<ViewerName, string> = {
    pane: '[data-evidence-case="image-viewers"] img',
    fullscreen: "[role=dialog] img:not([hidden])",
  };

  interface Reading {
    /** The picture's drawn box, and the box of the frame that clips it. */
    x: number; y: number; w: number; h: number;
    frame: { x: number; y: number; w: number; h: number };
    /** Drawn width over natural width. */
    scale: number;
    position: string | null;
    closed: boolean;
    /** What the page itself did under the viewer. */
    pageScale: number; scrollY: number; innerWidth: number;
    /** Pointer captures taken and context menus refused since the page loaded. */
    captures: number; menus: number; menusRefused: number; menuOnPicture: boolean;
  }

  const read = (page: Page, viewer: ViewerName): Promise<Reading> => page.evaluate((selector) => {
    const round = (value: number) => Math.round(value * 10) / 10;
    const img = document.querySelector<HTMLImageElement>(selector);
    const rect = img?.getBoundingClientRect() ?? new DOMRect();
    const frame = img?.closest(".overflow-hidden, .viewer-frame")?.getBoundingClientRect() ?? new DOMRect();
    const seen = (window as unknown as { viewerInput: { captures: number; menus: number; refused: number; onPicture: boolean } }).viewerInput;
    return {
      x: round(rect.x), y: round(rect.y), w: round(rect.width), h: round(rect.height),
      frame: { x: round(frame.x), y: round(frame.y), w: round(frame.width), h: round(frame.height) },
      scale: img?.naturalWidth ? Math.round((rect.width / img.naturalWidth) * 10_000) / 10_000 : 0,
      position: document.querySelector("[data-lightbox-position]")?.textContent?.trim() ?? null,
      closed: document.querySelector("[data-viewer-closed]") !== null,
      pageScale: round(window.visualViewport?.scale ?? 1), scrollY: round(window.scrollY), innerWidth: window.innerWidth,
      captures: seen.captures, menus: seen.menus, menusRefused: seen.refused, menuOnPicture: seen.onPicture,
    };
  }, PICTURE[viewer]);

  const WATCH = `window.viewerInput = { captures: 0, menus: 0, refused: 0, onPicture: false };
    const capture = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (id) { window.viewerInput.captures += 1; return capture.call(this, id); };
    addEventListener("contextmenu", (event) => { setTimeout(() => {
      window.viewerInput.menus += 1;
      if (event.defaultPrevented) window.viewerInput.refused += 1;
      window.viewerInput.onPicture = event.target instanceof HTMLImageElement;
    }); }, true);`;

  const centre = (reading: Reading) => ({ x: reading.frame.x + reading.frame.w / 2, y: reading.frame.y + reading.frame.h / 2 });
  /** How far the picture's centre moved between two readings. */
  const moved = (from: Reading, to: Reading) => ({ dx: Math.round((to.x + to.w / 2 - from.x - from.w / 2) * 10) / 10, dy: Math.round((to.y + to.h / 2 - from.y - from.h / 2) * 10) / 10 });
  const far = (delta: { dx: number; dy: number }) => Math.hypot(delta.dx, delta.dy);
  /** Where the picture's own point that sat under `point` in `from` is drawn in `to`, as a distance from `point`. */
  const drift = (from: Reading, to: Reading, point: { x: number; y: number }) => {
    const fx = (point.x - from.x) / from.w;
    const fy = (point.y - from.y) / from.h;
    return Math.round(Math.hypot(to.x + fx * to.w - point.x, to.y + fy * to.h - point.y) * 10) / 10;
  };
  /** How much of the picture is inside its frame, along each axis. */
  const overlap = (from: number, size: number, frameFrom: number, frameSize: number) => Math.round(Math.min(from + size, frameFrom + frameSize) - Math.max(from, frameFrom));
  const inView = ({ x, y, w, h, frame }: Reading) => ({ w: overlap(x, w, frame.x, frame.w), h: overlap(y, h, frame.y, frame.h) });
  const sameBox = (a: Reading, b: Reading) => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.w - b.w) <= 1 && Math.abs(a.h - b.h) <= 1;
  const settle = (page: Page, ms = 180) => page.waitForTimeout(ms);
  /** The file preview's buttons to zoom and fit show themselves to a moving mouse or on a zoomed picture, so they are
      pressed where they stand; the full-screen viewer draws none and takes the keys. */
  const press = async (page: Page, viewer: ViewerName, what: "zoomIn" | "fit") => {
    if (viewer === "fullscreen") return page.keyboard.press(what === "fit" ? "0" : "+");
    const button = page.locator(`button[aria-label="${translate("en", what === "fit" ? "preview.fitAgain" : "lightbox.zoomIn")}"]`);
    return button.evaluate((element) => (element as HTMLElement).click());
  };

  async function open(browser: Browser, base: string, viewer: ViewerName, phone: boolean) {
    const opened = await openFixture(
      browser, `${base}?case=image-viewers&viewer=${viewer}&lang=en`,
      phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, "dark", "en", "reduce", phone, phone ? 2 : 1,
    );
    await opened.page.addScriptTag({ content: WATCH });
    await opened.page.waitForFunction((selector) => {
      const img = document.querySelector<HTMLImageElement>(selector);
      return Boolean(img?.complete && img.naturalWidth > 0);
    }, PICTURE[viewer]);
    await settle(opened.page, 300);
    return { ...opened, cdp: await opened.context.newCDPSession(opened.page) };
  }

  async function desktop(browser: Browser, base: string, viewer: ViewerName, fail: (text: string) => void) {
    const { context, page, pageErrors, cdp } = await open(browser, base, viewer, false);
    const out: Record<string, unknown> = {};
    const mouse = (type: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel", x: number, y: number, more: Record<string, unknown> = {}) =>
      cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "none", buttons: 0, ...more } as never);
    const now = () => read(page, viewer);
    try {
      const fit = await now();
      out.fit = fit;
      await page.screenshot({ path: path.join(OUT, `${STAMP}-desktop-${viewer}-fit.png`) });
      await press(page, viewer, "zoomIn");
      await press(page, viewer, "zoomIn");
      await settle(page);
      const zoomed = await now();
      out.zoomed = zoomed;
      if (!(zoomed.scale > fit.scale)) fail("zooming in did not zoom");
      const at = centre(zoomed);

      /* A press that is not the primary button: the menu owns the release, and
         the pointer then moves with no button held. */
      const kinds = [
        { name: "right", held: { button: "right", buttons: 2 } },
        { name: "middle", held: { button: "middle", buttons: 4 } },
        { name: "ctrl-primary", held: { button: "left", buttons: 1, modifiers: 2 } },
        { name: "shift-primary", held: { button: "left", buttons: 1, modifiers: 8 } },
      ] as const;
      for (const { name, held } of kinds) {
        await mouse("mouseMoved", at.x, at.y);
        const before = await now();
        if (name === "right") await page.screenshot({ path: path.join(OUT, `${STAMP}-desktop-${viewer}-right-click-1-before.png`) });
        await mouse("mousePressed", at.x, at.y, { ...held, clickCount: 1 });
        await settle(page, 60);
        for (let step = 1; step <= 7; step += 1) await mouse("mouseMoved", at.x + step * 20, at.y + step * 13);
        await settle(page);
        const after = await now();
        if (name === "right") await page.screenshot({ path: path.join(OUT, `${STAMP}-desktop-${viewer}-right-click-2-after-menu.png`) });
        const follow = moved(before, after);
        out[`press-${name}`] = { before: { x: before.x, y: before.y }, after: { x: after.x, y: after.y }, follow, captures: after.captures - before.captures, menus: after.menus - before.menus, menusRefused: after.menusRefused, menuOnPicture: after.menuOnPicture };
        if (far(follow) > 0.5) fail(`${name} press: the picture followed the pointer by ${follow.dx}, ${follow.dy}`);
        if (after.captures !== before.captures) fail(`${name} press captured the pointer`);
        if (name === "right" && (after.menus - before.menus !== 1 || after.menusRefused || !after.menuOnPicture)) fail("the picture's own menu did not open on the right press");
        /* Let go wherever the pointer is, so the next press starts clean. */
        await mouse("mouseReleased", at.x + 140, at.y + 91, { button: held.button, clickCount: 1 });
        await settle(page, 60);
      }

      /* The primary button pans, and the pan ends with the release. */
      await mouse("mouseMoved", at.x, at.y);
      const panFrom = await now();
      await mouse("mousePressed", at.x, at.y, { button: "left", buttons: 1, clickCount: 1 });
      for (let step = 1; step <= 6; step += 1) await mouse("mouseMoved", at.x - step * 10, at.y + step * 7, { button: "left", buttons: 1 });
      await settle(page);
      const panned = await now();
      await mouse("mouseReleased", at.x - 60, at.y + 42, { button: "left", clickCount: 1 });
      await mouse("mouseMoved", at.x + 90, at.y + 120);
      await settle(page);
      const released = await now();
      out.pan = { drag: moved(panFrom, panned), afterRelease: moved(panned, released) };
      if (far({ dx: moved(panFrom, panned).dx + 60, dy: moved(panFrom, panned).dy - 42 }) > 1) fail(`a primary drag of -60, 42 moved the picture by ${JSON.stringify(moved(panFrom, panned))}`);
      if (far(moved(panned, released)) > 0.5) fail("the picture kept following after the release");

      /* A pan the window loses: its focus, then its capture. */
      for (const loss of ["blur", "lost-capture"] as const) {
        await mouse("mouseMoved", at.x, at.y);
        await mouse("mousePressed", at.x, at.y, { button: "left", buttons: 1, clickCount: 1 });
        await mouse("mouseMoved", at.x + 20, at.y, { button: "left", buttons: 1 });
        await settle(page, 60);
        const grabbed = await now();
        await page.evaluate((kind) => {
          if (kind === "blur") { window.dispatchEvent(new Event("blur")); return; }
          for (const node of document.querySelectorAll("*")) if (node.hasPointerCapture(1)) node.releasePointerCapture(1);
        }, loss);
        for (let step = 1; step <= 5; step += 1) await mouse("mouseMoved", at.x + 20 + step * 20, at.y + step * 20, { button: "left", buttons: 1 });
        await settle(page);
        const after = await now();
        out[`pan-${loss}`] = { follow: moved(grabbed, after) };
        if (far(moved(grabbed, after)) > 0.5) fail(`after ${loss} the picture followed the pointer by ${JSON.stringify(moved(grabbed, after))}`);
        await mouse("mouseReleased", at.x + 120, at.y + 100, { button: "left", clickCount: 1 });
        await settle(page, 60);
      }

      /* The wheel, plain and as a trackpad pinch, zooms about the cursor. */
      for (const [name, more, delta] of [["wheel", {}, -100], ["ctrl-wheel", { modifiers: 2 }, -30]] as const) {
        await press(page, viewer, "fit");
        await settle(page);
        const start = await now();
        const point = { x: centre(start).x + 120, y: centre(start).y - 70 };
        await mouse("mouseMoved", point.x, point.y);
        for (let turn = 0; turn < 3; turn += 1) await mouse("mouseWheel", point.x, point.y, { ...more, deltaX: 0, deltaY: delta });
        await settle(page);
        const end = await now();
        out[name] = { from: start.scale, to: end.scale, drift: drift(start, end, point), pageScale: end.pageScale, innerWidth: end.innerWidth, scrollY: end.scrollY };
        if (!(end.scale > start.scale * 1.2)) fail(`${name} did not zoom in (${start.scale} to ${end.scale})`);
        if (drift(start, end, point) > 1.5) fail(`${name} moved the point under the cursor by ${drift(start, end, point)}px`);
        if (end.innerWidth !== start.innerWidth || end.pageScale !== 1 || end.scrollY !== 0) fail(`${name} zoomed or scrolled the page`);
      }

      /* Thrown as far as a drag goes, some of the picture stays in the frame. */
      const edge = await now();
      const grip = centre(edge);
      for (let throwAt = 0; throwAt < 4; throwAt += 1) {
        await mouse("mouseMoved", grip.x, grip.y);
        await mouse("mousePressed", grip.x, grip.y, { button: "left", buttons: 1, clickCount: 1 });
        for (let step = 1; step <= 10; step += 1) await mouse("mouseMoved", grip.x + step * 60, grip.y + step * 36, { button: "left", buttons: 1 });
        await mouse("mouseReleased", grip.x + 600, grip.y + 360, { button: "left", clickCount: 1 });
      }
      await settle(page);
      const thrown = await now();
      out.thrown = { box: { x: thrown.x, y: thrown.y, w: thrown.w, h: thrown.h }, inView: inView(thrown) };
      await page.screenshot({ path: path.join(OUT, `${STAMP}-desktop-${viewer}-thrown.png`) });
      if (inView(thrown).w < 40 || inView(thrown).h < 40) fail(`the picture was thrown out of the frame: ${JSON.stringify(inView(thrown))} left in view`);

      /* Zooming out past fit is fit. */
      await mouse("mouseMoved", grip.x, grip.y);
      for (let turn = 0; turn < 40; turn += 1) await mouse("mouseWheel", grip.x, grip.y, { deltaX: 0, deltaY: 100 });
      await settle(page);
      const out40 = await now();
      out.zoomedOut = { scale: out40.scale, fit: fit.scale, box: { x: out40.x, y: out40.y, w: out40.w, h: out40.h } };
      if (!sameBox(out40, fit)) fail(`zooming out past fit left the picture at ${JSON.stringify(out.zoomedOut)}`);

      /* A double click goes to zoomed and back. */
      await press(page, viewer, "fit");
      await settle(page);
      const twice = async () => {
        for (const clickCount of [1, 2]) {
          await mouse("mousePressed", grip.x, grip.y, { button: "left", buttons: 1, clickCount });
          await mouse("mouseReleased", grip.x, grip.y, { button: "left", clickCount });
        }
        await settle(page);
        return now();
      };
      const doubled = await twice();
      const back = await twice();
      out.doubleClick = { fit: fit.scale, zoomed: doubled.scale, back: back.scale };
      if (!(doubled.scale > fit.scale * 1.2)) fail("a double click at fit did not zoom");
      if (!sameBox(back, fit)) fail("a second double click did not return to fit");
      if (pageErrors.length) fail(`page errors ${pageErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
    return out;
  }

  async function phone(browser: Browser, base: string, viewer: ViewerName, fail: (text: string) => void) {
    const { context, page, pageErrors, cdp } = await open(browser, base, viewer, true);
    const out: Record<string, unknown> = {};
    type Finger = { x: number; y: number; id: number };
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", fingers: Finger[]) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: fingers.map(({ x, y, id }) => ({ x, y, id })) });
    /* A lift can land in the same render as the last move, which brings the
       picture's short transition back for that step; on a busy machine two
       frames end inside it. The reading waits for the picture to arrive. */
    const now = async () => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate((selector) => Promise.allSettled(document.querySelector(selector)?.getAnimations().map((animation) => animation.finished) ?? []), PICTURE[viewer]);
      return read(page, viewer);
    };
    /** One finger from `from` by `dx`, `dy`, lifted at the end. */
    const drag = async (from: { x: number; y: number }, dx: number, dy: number, steps = 10) => {
      await touch("touchStart", [{ ...from, id: 0 }]);
      for (let step = 1; step <= steps; step += 1) {
        await touch("touchMove", [{ x: from.x + (dx * step) / steps, y: from.y + (dy * step) / steps, id: 0 }]);
        await page.waitForTimeout(12);
      }
      await touch("touchEnd", []);
    };
    /** Two fingers about `mid`, from `from` px apart to `to`, each lifted in turn. */
    const pinch = async (mid: { x: number; y: number }, from: number, to: number, watch?: (reading: Reading) => void) => {
      const pair = (gap: number): Finger[] => [{ x: mid.x - gap / 2, y: mid.y, id: 0 }, { x: mid.x + gap / 2, y: mid.y, id: 1 }];
      await touch("touchStart", [pair(from)[0]!]);
      const one = await now();
      await touch("touchStart", pair(from));
      const two = await now();
      for (let step = 1; step <= 16; step += 1) {
        await touch("touchMove", pair(from + ((to - from) * step) / 16));
        if (watch) watch(await now());
        else await page.waitForTimeout(12);
      }
      const spread = await now();
      await touch("touchEnd", [pair(to)[0]!]);
      const lifted = await now();
      await touch("touchEnd", []);
      const done = await now();
      return { one, two, spread, lifted, done };
    };
    try {
      const fit = await now();
      out.fit = fit;
      await page.screenshot({ path: path.join(OUT, `${STAMP}-phone-390-${viewer}-1-fit.png`) });
      const mid = { x: centre(fit).x + 30, y: centre(fit).y - 20 };
      const tapTwice = async () => {
        for (let tap = 0; tap < 2; tap += 1) {
          await touch("touchStart", [{ ...mid, id: 0 }]);
          await touch("touchEnd", []);
          await page.waitForTimeout(90);
        }
        await settle(page, 450);
        return now();
      };

      /* At fit one finger belongs to the viewer's own navigation. */
      if (viewer === "fullscreen") {
        await drag(mid, -190, 6);
        await settle(page, 350);
        const next = await now();
        await drag(mid, 190, -6);
        await settle(page, 350);
        const previous = await now();
        out.fitSwipe = { afterLeft: next.position, afterRight: previous.position, pictureLeftAt: moved(fit, previous) };
        if (next.position !== "2 / 3" || previous.position !== "1 / 3") fail(`a sideways swipe at fit read ${next.position} then ${previous.position}`);
        if (!sameBox(previous, fit)) fail(`two sideways swipes at fit left the picture moved by ${JSON.stringify(moved(fit, previous))}`);
      } else {
        await drag(mid, -150, 40);
        await settle(page);
        const still = await now();
        out.fitDrag = { moved: moved(fit, still), scrollY: still.scrollY };
        if (!sameBox(still, fit)) fail(`one finger at fit moved the picture by ${JSON.stringify(moved(fit, still))} and scrolled the page to ${still.scrollY}`);
        await page.evaluate(() => window.scrollTo(0, 0));
      }

      /* Zoomed with the button, one finger pans, and a later touch somewhere
         else finds the picture where that finger left it. */
      /* Chromium now and then drops the click of a tap that lands within half
         a second of the last finger lifting, in either viewer and before this
         change too, so a button is tapped a second after the gesture. */
      await settle(page, 1200);
      /* On the phone the pane shows its buttons once the picture is zoomed; at fit a double tap zooms it. */
      if (viewer === "pane") await tapTwice(); else await press(page, viewer, "zoomIn");
      await press(page, viewer, "zoomIn");
      await settle(page);
      const byButton = await now();
      await drag(mid, -50, 60);
      const dragged = await now();
      await page.waitForTimeout(400);
      const elsewhere = { x: mid.x + 60, y: mid.y - 30 };
      await touch("touchStart", [{ ...elsewhere, id: 0 }]);
      await touch("touchMove", [{ x: elsewhere.x + 3, y: elsewhere.y, id: 0 }]);
      const stuck = await now();
      await touch("touchEnd", []);
      out.buttonZoomThenTouch = { zoomed: byButton.scale, drag: moved(byButton, dragged), laterTouch: moved(dragged, stuck), scrollY: stuck.scrollY, pageScale: stuck.pageScale };
      if (!(byButton.scale > fit.scale)) fail("zooming in did not zoom");
      if (far({ dx: moved(byButton, dragged).dx + 50, dy: moved(byButton, dragged).dy - 60 }) > 1.5) fail(`one finger dragged -50, 60 moved the button-zoomed picture by ${JSON.stringify(moved(byButton, dragged))}`);
      if (far(moved(dragged, stuck)) > 4) fail(`the picture jumped to a later touch by ${JSON.stringify(moved(dragged, stuck))}`);
      if (stuck.scrollY !== 0) fail(`a pan of the zoomed picture scrolled the page to ${stuck.scrollY}`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await settle(page, 1200);
      await press(page, viewer, "fit");
      await settle(page);

      /* Two fingers spread to three times their distance about `mid`. */
      const scales: number[] = [];
      const grown = await pinch(mid, 80, 240, (reading) => scales.push(reading.scale));
      await settle(page);
      await page.screenshot({ path: path.join(OUT, `${STAMP}-phone-390-${viewer}-2-pinched.png`) });
      const steps = scales.map((scale, at) => scale / (scales[at - 1] ?? grown.two.scale));
      out.pinch = {
        fit: fit.scale, to: grown.spread.scale, ratio: Math.round((grown.spread.scale / fit.scale) * 100) / 100, scales,
        secondFingerLands: { ...moved(grown.one, grown.two), scale: grown.two.scale / grown.one.scale },
        midpointDrift: drift(grown.two, grown.spread, mid),
        firstFingerLifts: { ...moved(grown.spread, grown.lifted), scale: grown.lifted.scale / grown.spread.scale },
        lastFingerLifts: { ...moved(grown.lifted, grown.done), scale: grown.done.scale / grown.lifted.scale },
        largestStep: Math.round(Math.max(...steps) * 1000) / 1000, smallestStep: Math.round(Math.min(...steps) * 1000) / 1000,
        pageScale: grown.done.pageScale, scrollY: grown.done.scrollY,
      };
      if (far(moved(grown.one, grown.two)) > 0.5 || grown.two.scale !== grown.one.scale) fail(`the picture jumped when the second finger landed: ${JSON.stringify(moved(grown.one, grown.two))}`);
      if (Math.abs(grown.spread.scale / fit.scale - 3) > 0.1) fail(`fingers spread to three times their distance scaled the picture ${grown.spread.scale / fit.scale} times`);
      if (Math.min(...steps) < 0.999 || Math.max(...steps) > 1.2) fail(`the pinch did not grow evenly: steps between ${Math.min(...steps)} and ${Math.max(...steps)}`);
      if (drift(grown.two, grown.spread, mid) > 2) fail(`the point between the fingers moved by ${drift(grown.two, grown.spread, mid)}px`);
      if (far(moved(grown.spread, grown.lifted)) > 0.5 || far(moved(grown.lifted, grown.done)) > 0.5 || grown.done.scale !== grown.spread.scale) fail("the picture jumped when a finger lifted");
      if (grown.done.pageScale !== 1 || grown.done.scrollY !== 0) fail(`the page itself zoomed to ${grown.done.pageScale} or scrolled to ${grown.done.scrollY} under the pinch`);

      /* A later touch somewhere else: the picture stays where the fingers left it. */
      const later = { x: mid.x - 70, y: mid.y + 130 };
      await touch("touchStart", [{ ...later, id: 0 }]);
      const touched = await now();
      await touch("touchMove", [{ x: later.x + 3, y: later.y, id: 0 }]);
      const nudged = await now();
      await touch("touchEnd", []);
      out.laterTouch = { onTouch: moved(grown.done, touched), onNudge: moved(grown.done, nudged) };
      if (far(moved(grown.done, touched)) > 0.5 || far(moved(grown.done, nudged)) > 4) fail(`the picture jumped to a later touch: ${JSON.stringify(out.laterTouch)}`);

      /* One finger pans the zoomed picture by what the finger travelled. */
      const panFrom = await now();
      await drag(mid, -50, 60);
      const panned = await now();
      out.onefingerPan = { drag: moved(panFrom, panned), scale: panned.scale / panFrom.scale, pageScale: panned.pageScale, scrollY: panned.scrollY };
      if (far({ dx: moved(panFrom, panned).dx + 50, dy: moved(panFrom, panned).dy - 60 }) > 1.5 || panned.scale !== panFrom.scale) fail(`one finger dragged -50, 60 moved the zoomed picture by ${JSON.stringify(moved(panFrom, panned))}`);
      if (panned.scrollY !== 0) fail("a one-finger pan scrolled the page");

      for (let throwAt = 0; throwAt < 4; throwAt += 1) await drag({ x: 60, y: centre(fit).y - 200 }, 300, 380);
      await settle(page);
      const thrown = await now();
      out.thrown = { box: { x: thrown.x, y: thrown.y, w: thrown.w, h: thrown.h }, inView: inView(thrown), scrollY: thrown.scrollY };
      await page.screenshot({ path: path.join(OUT, `${STAMP}-phone-390-${viewer}-3-thrown.png`) });
      if (inView(thrown).w < 40 || inView(thrown).h < 40) fail(`the picture was thrown out of the frame: ${JSON.stringify(inView(thrown))} left in view`);

      /* Fingers closed past fit: fit. */
      await pinch(centre(fit), 300, 40);
      const shrunk = await pinch(centre(fit), 300, 40);
      await settle(page);
      out.pinchedIn = { scale: shrunk.done.scale, fit: fit.scale, box: { x: shrunk.done.x, y: shrunk.done.y, w: shrunk.done.w, h: shrunk.done.h } };
      await page.screenshot({ path: path.join(OUT, `${STAMP}-phone-390-${viewer}-4-pinched-in.png`) });
      if (!sameBox(shrunk.done, fit)) fail(`closing the fingers past fit left the picture at ${JSON.stringify(out.pinchedIn)}`);

      /* A double tap goes to zoomed and back. */
      const doubled = await tapTwice();
      const back = await tapTwice();
      out.doubleTap = { fit: fit.scale, zoomed: doubled.scale, back: back.scale };
      if (!(doubled.scale > fit.scale * 1.2)) fail("a double tap at fit did not zoom");
      if (!sameBox(back, fit)) fail("a second double tap did not return to fit");

      /* A vertical drag at fit closes the fullscreen viewer. */
      if (viewer === "fullscreen") {
        const open = await page.locator("[data-viewer-closed]").count() === 0;
        await drag(mid, 5, 260);
        await settle(page, 350);
        const closed = await page.locator("[data-viewer-closed]").count() === 1;
        out.fitVerticalDrag = { openBefore: open, closed };
        if (!open) fail("the viewer had closed before the vertical drag");
        if (!closed) fail("a vertical drag at fit did not close the viewer");
      }
      const last = await page.evaluate(() => ({ pageScale: window.visualViewport?.scale ?? 1, scrollY: window.scrollY }));
      out.page = last;
      if (last.pageScale !== 1 || last.scrollY !== 0) fail(`the page ended zoomed to ${last.pageScale} or scrolled to ${last.scrollY}`);
      if (pageErrors.length) fail(`page errors ${pageErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
    return out;
  }

  browserTest("the picture goes where the hand put it, and nowhere after the hand lets go", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const served = await serveEvidenceFixture(OUT, FIXTURE);
    const server = await chromium.launchServer(LAUNCH);
    const browserPid = server.process().pid!;
    fs.writeFileSync(path.join(OUT, "browser.pid"), `${browserPid}\n`);
    const browser = await chromium.connect(server.wsEndpoint());
    const failures: string[] = [];
    const readings: Record<string, unknown> = {};
    try {
      for (const viewer of VIEWERS) for (const surface of ["desktop-1280", "phone-390"] as const) {
        const key = `${surface}-${viewer}`;
        const fail = (text: string) => failures.push(`${key}: ${text}`);
        try {
          readings[key] = await (surface === "phone-390" ? phone : desktop)(browser, served.base, viewer, fail);
        } catch (error) {
          fail(error instanceof Error ? error.message.split("\n")[0]! : String(error));
        }
      }
      fs.writeFileSync(path.join(EVIDENCE, `${STAMP}.json`), `${JSON.stringify({ readings, failures }, null, 2)}\n`);
      if (STAMP === "after") expect(failures).toEqual([]);
    } finally {
      await browser.close(); await server.close(); served.stop();
      let alive = false;
      try { process.kill(browserPid, 0); alive = true; } catch { /* Recorded browser exited. */ }
      expect(alive).toBe(false);
    }
  }, 600_000);
});

describe("a control's hint never outlives its click", () => {
  /*
   * Operator report: after a click on a control its hint stayed on screen, and
   * it was still there after switching to another orchestrator.
   *
   * The production field in the orchestrator conversation, under a real mouse
   * and a real keyboard. Chromium drops a button's focus the moment React
   * writes `disabled` onto it, inside the commit, and React delivers no blur
   * from there: a Hint that opened on the click's focus never heard that the
   * focus was gone. The field stays mounted when it is handed the next
   * conversation, so that Hint was carried into it.
   *
   * Stop disables itself while its request is out; the request is held here so
   * it is read while busy. «⋯» opens a menu over its own hint. Compact is a row
   * of that menu and needs no hint.
   */

  type Page = Awaited<ReturnType<typeof openFixture>>["page"];
  type Steps = { open: (conversation: string) => void; working: (on: boolean) => void };
  const HINT_SHOWN_MS = 400;
  const URL_QUERY = "?case=own-message-steps&surface=orchestrator&lang=en";
  const more = "[data-composer-more-actions]";
  const stop = "[data-composer-interrupt]";
  const MORE_HINT = translate("en", "strip.moreActions");
  const STOP_HINT = `${translate("en", "composer.interrupt")} · Esc`;
  const HOLD = `window.heldControls = [];
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const url = String(input);
      if (url === "/api/conversation-host" || url.startsWith("/api/conversation-host")) {
        await new Promise((resolve) => window.heldControls.push(resolve));
        return Response.json({ ok: true });
      }
      return send(input, init);
    };`;

  const hints = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')].map((node) => node.textContent));
  const disabled = (page: Page, selector: string) => page.evaluate((query) => document.querySelector<HTMLButtonElement>(query)!.disabled, selector);
  const focused = (page: Page, selector: string) => page.evaluate((query) => document.activeElement === document.querySelector(query), selector);
  const release = (page: Page) => page.evaluate(() => {
    for (const answer of (window as unknown as { heldControls: (() => void)[] }).heldControls.splice(0)) answer();
  });
  const switchConversation = (page: Page, conversation = "another-orchestrator") => page.evaluate((id) => {
    (window as unknown as { ownSteps: Steps }).ownSteps.open(id);
  }, conversation);
  async function rest(page: Page, selector: string): Promise<void> {
    const box = (await page.locator(selector).first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(HINT_SHOWN_MS);
  }
  async function press(page: Page): Promise<void> {
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(HINT_SHOWN_MS);
  }
  async function leave(page: Page): Promise<void> {
    await page.mouse.move(40, 40, { steps: 4 });
    await page.waitForTimeout(HINT_SHOWN_MS);
  }

  browserTest("More actions, Stop, a keyboard focus and a held finger in Chromium", async () => {
    const out = path.resolve(".artifacts/control-hints");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    let browser: Browser | null = null;
    const scene = async (run: (page: Page, context: Awaited<ReturnType<typeof openFixture>>["context"]) => Promise<void>) => {
      const { context, page, pageErrors } = await openFixture(browser!, `${served.base}${URL_QUERY}`, { width: 1280, height: 900 }, "dark", "en");
      try {
        await page.waitForSelector(more, { timeout: 20_000 });
        await page.evaluate(() => (window as unknown as { ownSteps: Steps }).ownSteps.working(true));
        await page.waitForSelector(stop, { timeout: 20_000 });
        await page.evaluate(HOLD);
        await run(page, context);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    };
    try {
      browser = await chromium.launch(LAUNCH);

      /* «⋯»: hover, open its menu, close it, leave, switch. */
      await scene(async (page) => {
        await rest(page, more);
        expect(await hints(page)).toEqual([MORE_HINT]);
        await press(page);
        expect(await page.locator("[role=menu]").count()).toBe(1);
        expect(await hints(page)).toEqual([]);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector("[role=menu]"));
        await leave(page);
        expect(await hints(page)).toEqual([]);
        await switchConversation(page);
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
        await page.screenshot({ path: path.join(out, "more-after-switch.png") });
        /* A pointer that arrives anew is still told what the control does. */
        await rest(page, more);
        expect(await hints(page)).toEqual([MORE_HINT]);
        await leave(page);
        expect(await hints(page)).toEqual([]);
      });

      /* Stop: one click disables it; the conversation is switched while it is busy. */
      await scene(async (page) => {
        await rest(page, stop);
        expect(await hints(page)).toEqual([STOP_HINT]);
        await press(page);
        expect(await disabled(page, stop)).toBe(true);
        expect(await hints(page)).toEqual([]);
        await leave(page);
        await switchConversation(page);
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
        await release(page);
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
      });

      /* Keyboard: Tab onto a control shows its hint, activating it closes the
         hint, and so does a key pressed with the focus still on the control. */
      await scene(async (page) => {
        await page.locator("[data-own-step-control=previous]").first().focus();
        await page.keyboard.press("Tab");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await focused(page, more)).toBe(true);
        expect(await hints(page)).toEqual([MORE_HINT]);
        await page.screenshot({ path: path.join(out, "keyboard-focus.png") });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([MORE_HINT]);
        for (let step = 0; step < 6 && !(await focused(page, stop)); step += 1) await page.keyboard.press("Tab");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await focused(page, stop)).toBe(true);
        expect(await hints(page)).toEqual([STOP_HINT]);
        await page.keyboard.press("Enter");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await disabled(page, stop)).toBe(true);
        expect(await hints(page)).toEqual([]);
        await release(page);
        await switchConversation(page);
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
      });

      /* A hint already open when the panel is handed another conversation, with
         no input in between: by keyboard focus on «⋯», then by a pointer
         resting on Stop. */
      await scene(async (page) => {
        await page.locator("[data-own-step-control=previous]").first().focus();
        await page.keyboard.press("Tab");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([MORE_HINT]);
        await switchConversation(page);
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await page.evaluate(() => document.querySelector("[data-link-path]")!.getAttribute("data-link-path"))).toBe("/another-orchestrator.jsonl");
        expect(await focused(page, more)).toBe(true);
        expect(await hints(page)).toEqual([]);
        await page.screenshot({ path: path.join(out, "open-hint-after-handoff.png") });
        await rest(page, stop);
        expect(await hints(page)).toEqual([STOP_HINT]);
        await switchConversation(page, "third-orchestrator");
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
        /* The pointer leaves and arrives anew: the hint is back. */
        await leave(page);
        await rest(page, stop);
        expect(await hints(page)).toEqual([STOP_HINT]);
      });

      /* Touch: a held finger still opens the hint, and lifting it closes it. */
      await scene(async (page, context) => {
        const box = (await page.locator(more).first().boundingBox())!;
        const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        const cdp = await context.newCDPSession(page);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([MORE_HINT]);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await page.waitForTimeout(HINT_SHOWN_MS);
        expect(await hints(page)).toEqual([]);
      });
    } finally {
      await browser?.close();
      served.stop();
    }
  }, 240_000);
});


describe("prototype decision forms: rejection stays in the seat's conversation", () => {
  browserTest("a taskless form with existing frames requires corrections and records rejection in the feed", async () => {
    const out = path.resolve(".artifacts/prototype-review/decision-feed");
    fs.mkdirSync(out, { recursive: true });
    // The shared board fixture renders the seat's production conversation and its decision sheet.
    const served = await serveEvidenceFixture(out);
    const browser = await chromium.launch(LAUNCH);
    const readings: Record<string, unknown>[] = [];
    try {
      for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?decisions=reject`, { width: 390, height: 844 }, scheme, lang, "reduce", true);
        try {
          await page.locator("[data-mobile2-seat-open]").click();
          const pointer = page.locator("[data-decision-pointer-open]");
          await pointer.waitFor({ timeout: 30_000 });
          await pointer.click();
          const card = page.locator('[data-decision-card="open"]');
          await card.locator("[data-decision-reject]").click();
          expect(await card.locator("[data-decision-send]").isEnabled()).toBe(false);
          expect(await card.locator("[data-decision-reject-needs]").count()).toBe(1);
          await card.locator("[data-decision-comment]").fill("Simplify every frame.");
          await card.locator("[data-decision-send]").click();
          await page.keyboard.press("Escape");
          const rejected = page.locator("[data-decision-pointer] [data-decision-rejected]");
          await rejected.waitFor({ timeout: 15_000 });
          expect(await rejected.textContent()).toBe(translate(lang, "proto.rejected"));
          expect(await page.locator("[data-decision-record-comment]").textContent()).toBe("Simplify every frame.");
          const posts = await page.evaluate(() => (window as unknown as { decisionPosts: { chosen: number[]; reject?: boolean; comment: string }[] }).decisionPosts);
          expect(posts.at(-1)).toMatchObject({ chosen: [], reject: true, comment: "Simplify every frame." });
          expect(pageErrors).toEqual([]);
          readings.push({ lang, scheme, posts, rejected: await rejected.textContent() });
          await page.screenshot({ path: path.join(out, `${lang}-${scheme}-rejected.png`) });
        } finally { await context.close(); }
      }
      fs.writeFileSync("evidence/prototype-review/decision-feed.json", JSON.stringify(readings, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  }, 240_000);
});


describe("automatic long-text attachment", () => {
  const OPENING = "Привіт, це експорт Telegram.";
  const LONG = `${OPENING} ${"я".repeat(30_000)}`;
  browserTest("sent message shows the opening words and a file link at desktop and 390px, light and dark", async () => {
    const out = path.resolve(".artifacts/long-text-attachment");
    const evidence = path.resolve("evidence/long-text-attachment");
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(evidence, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const readings: Record<string, unknown> = {};
    const cases: { width: number; scheme: "light" | "dark"; lang: "en" | "uk"; files: number; retry: boolean }[] = [];
    for (const width of [1440, 390]) for (const scheme of ["light", "dark"] as const) for (const lang of ["uk", "en"] as const) {
      for (const files of [0, 3]) cases.push({ width, scheme, lang, files, retry: false });
    }
    for (const width of [1440, 390]) cases.push({ width, scheme: "dark", lang: "uk", files: 0, retry: true });
    try {
      for (const { width, scheme, lang, files, retry } of cases) {
        const height = width === 390 ? 844 : 900;
        const { context, page, pageErrors } = await openFixture(browser,
          `${served.base}?case=lifecycle&lang=${lang}&long-text=1${retry ? "&retry-long-text=1" : ""}`,
          { width, height }, scheme, lang, "no-preference", width === 390);
        try {
          await page.waitForSelector("textarea");
          await page.fill("textarea", LONG);
          if (files) {
            await page.setInputFiles('input[type="file"]', [1, 2, 3].map((n) => ({
              name: `notes-${n}.pdf`, mimeType: "application/pdf", buffer: Buffer.from(`%PDF-1.4 notes ${n}`),
            })));
            await page.waitForFunction((n) => document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length === n, files);
          }
          await page.click('button[type="submit"]');
          if (retry) {
            // Send again stands in the menu of the message's own sign.
            await page.locator("[data-operator-delivery=lost] > button").click();
            await page.locator("[data-outbox-retry]:visible").click();
          }
          await page.waitForSelector("[data-text-attachment]");
          await page.locator("[data-text-attachment]").scrollIntoViewIfNeeded();
          const read = () => page.evaluate(({ viewportWidth, viewportHeight }) => {
            const chip = document.querySelector("[data-text-attachment]") as HTMLElement;
            const bubble = chip.closest("[data-user-bubble]") as HTMLElement;
            const excerpt = bubble.querySelector("[data-text-excerpt]") as HTMLElement | null;
            const row = chip.parentElement as HTMLElement;
            const style = getComputedStyle(chip);
            const rect = chip.getBoundingClientRect();
            const bubbleRect = bubble.getBoundingClientRect();
            const excerptRect = excerpt?.getBoundingClientRect();
            const lineHeight = excerpt ? parseFloat(getComputedStyle(excerpt).lineHeight) || 0 : 0;
            const caption = [...row.children].filter((node) => node !== chip).map((node) => node.textContent?.trim()).join(" ");
            return {
              chip: chip.textContent?.trim(), href: chip.getAttribute("href"), icon: Boolean(chip.querySelector("svg")),
              emoji: bubble.textContent?.includes("📎") ?? false,
              chipColor: style.color, bubbleColor: getComputedStyle(bubble).color,
              excerpt: excerpt?.textContent ?? null,
              excerptLines: excerptRect && lineHeight ? Math.round(excerptRect.height / lineHeight) : null,
              caption,
              bubbleText: bubble.innerText.replace(/\s+/g, " ").trim(),
              chip_rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
              bubble_rect: { left: bubbleRect.left, right: bubbleRect.right },
              overflow: Math.max(0, document.documentElement.scrollWidth - viewportWidth),
              inViewport: rect.left >= 0 && rect.right <= viewportWidth && rect.top >= 0 && rect.bottom <= viewportHeight,
              failed: Boolean(document.querySelector("[data-outbox-retry]")),
              implementationVisible: document.body.textContent?.includes("Read the file in full") ?? false,
              longTextVisible: document.body.textContent?.includes("я".repeat(200)) ?? false,
              chips: document.querySelectorAll("[data-text-attachment]").length,
            };
          }, { viewportWidth: width, viewportHeight: height });
          const reading = await read();
          expect(pageErrors).toEqual([]);
          expect(reading.chip).toBe("message.txt");
          expect(reading.icon).toBe(true);
          expect(reading.emoji).toBe(false);
          expect(reading.excerpt).toContain(OPENING);
          expect(reading.excerptLines).toBeLessThanOrEqual(2);
          expect(reading.bubbleText.startsWith(OPENING)).toBe(true);
          expect(reading.caption).toBe(files ? (lang === "uk" ? "3 вкладення" : "3 attachments") : "");
          expect(reading.caption).not.toContain("4");
          // A link in the message: its icon and its colour tell it from the words.
          expect(reading.chipColor).not.toBe(reading.bubbleColor);
          expect(reading.overflow).toBeLessThanOrEqual(1);
          expect(reading.inViewport).toBe(true);
          expect(reading.chip_rect.right).toBeLessThanOrEqual(reading.bubble_rect.right);
          expect(reading.failed).toBe(false);
          expect(reading.implementationVisible).toBe(false);
          expect(reading.longTextVisible).toBe(false);
          const tag = `${width}-${scheme}-${lang}-${files ? "files" : "plain"}${retry ? "-retry" : "-send"}`;
          readings[tag] = reading;
          await page.screenshot({ path: path.join(out, `${tag}.png`) });
          if (width === 1440 && scheme === "dark" && !retry) {
            await page.hover("[data-text-attachment]");
            const hovered = await page.evaluate(() => getComputedStyle(document.querySelector("[data-text-attachment]")!).textDecorationLine);
            expect(hovered).toBe("underline");
            readings[`${tag}-hover`] = hovered;
            await page.screenshot({ path: path.join(out, `${tag}-hover.png`) });
            await page.mouse.move(0, 0);
          }
          // Adoption uses the same marker: one chip, the same words and caption.
          await page.evaluate(() => (window as unknown as { llvHost: { echo(): void } }).llvHost.echo());
          await page.waitForTimeout(300);
          expect(await page.locator("[data-outbox-entry]").count()).toBe(0);
          const adopted = await read();
          expect(adopted.chips).toBe(1);
          expect(adopted.excerpt).toBe(reading.excerpt);
          expect(adopted.caption).toBe(reading.caption);
          await page.screenshot({ path: path.join(out, `${tag}-adopted.png`) });
        } finally { await context.close(); }
      }
    } finally { await browser.close(); served.stop(); }
    fs.writeFileSync(path.join(evidence, "readings.json"), `${JSON.stringify(readings, null, 2)}\n`);
  }, 900_000);
});

/* Numeric parser work is timed separately from React/layout in this existing
   conversation driver. An optional private manifest supplies frozen rollouts;
   only hashes, counts and timings are written to the public evidence. */
describe("Codex history paging", () => {
  browserTest("Codex history paging: paired parser measurements and full/paged equality", async () => {
    const { codexHistoryCorpus } = await import("../feed/__fixtures__/codexHistory");
    const { createHash } = await import("node:crypto");
    const out = path.resolve(".artifacts/codex-history");
    fs.mkdirSync(out, { recursive: true });
    const revision = Bun.spawnSync(["git", "rev-parse", `${process.env.LLV_HISTORY_BASE ?? "origin/main"}^{commit}`]);
    if (revision.exitCode !== 0) throw new Error("cannot resolve parser baseline");
    const base = revision.stdout.toString().trim();
    const sources = new Map<string, string>();
    for (const name of ["parse", "contextTokens"]) {
      const result = Bun.spawnSync(["git", "show", `${base}:src/components/feed/${name}.ts`]);
      if (result.exitCode !== 0) throw new Error(`cannot read parser baseline: ${name}`);
      sources.set(path.resolve(`src/components/feed/${name}.ts`), result.stdout.toString());
    }
    const build = async (baseline: boolean) => {
      const result = await Bun.build({
        entrypoints: ["history-probe"], target: "browser", format: "iife", minify: true,
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        plugins: [{ name: "history-probe", setup(builder) {
          builder.onResolve({ filter: /^history-probe$/ }, () => ({ path: "history-probe", namespace: "history-probe" }));
          builder.onLoad({ filter: /.*/, namespace: "history-probe" }, () => ({ loader: "ts", resolveDir: process.cwd(), contents: `
            import * as parser from ${JSON.stringify(path.resolve("src/components/feed/parse.ts"))};
            import {comparableHistory, realHistoryIds} from ${JSON.stringify(path.resolve("src/components/feed/__fixtures__/codexHistoryComparison.ts"))};
            globalThis.${baseline ? "historyBefore" : "historyAfter"} = {...parser, ids: realHistoryIds, shape: s => comparableHistory(s, parser, globalThis.historyRealIds)};
          ` }));
          if (baseline) builder.onLoad({ filter: /[/\\]feed[/\\](?:parse|contextTokens)\.ts$/ }, args => {
            const contents = sources.get(args.path);
            return contents ? { contents, loader: "ts" } : undefined;
          });
        } }],
      });
      if (!result.success) throw new Error(result.logs.join("\n"));
      return result.outputs[0].text();
    };
    const bundles = [await build(true), await build(false)];
    const candidate = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
    const sourceHashes = ["src/components/feed/parse.ts", "src/components/feed/contextTokens.ts", "src/components/feed/codexHistory.ts", "src/components/feed/__fixtures__/codexHistoryComparison.ts", "src/components/conversation/conversationWindow.browser.test.tsx"].map(file => ({ path: file, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex") }));
    const manifest = process.env.LLV_CODEX_HISTORY_MANIFEST
      ? JSON.parse(fs.readFileSync(process.env.LLV_CODEX_HISTORY_MANIFEST, "utf8")) as { label: string; source: string; sha256: string }[]
      : [533, 866, 1112, 1277, 3146].map((length, index) => ({ label: String.fromCharCode(65 + index), lines: codexHistoryCorpus(length, 16000) }));
    const browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"] });
    const readings: unknown[] = [];
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      for (const content of bundles) await page.addScriptTag({ content });
      const cdp = await context.newCDPSession(page);
      for (const fixture of manifest) {
        const bytes = "source" in fixture ? fs.readFileSync(fixture.source) : Buffer.from(fixture.lines.join("\n") + "\n");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if ("sha256" in fixture) expect(sha256).toBe(fixture.sha256);
        const lines = bytes.toString("utf8").trimEnd().split("\n");
        await page.evaluate(lines => {
          const g = globalThis as unknown as { historyLines: string[]; historyRealIds: Set<string>; historyAfter: { ids(lines: string[]): Set<string> } };
          g.historyLines = lines; g.historyRealIds = g.historyAfter.ids(lines);
        }, lines);
        for (const rate of [1, 4]) for (const partition of ["300-lines", "4-MiB"]) {
          await cdp.send("Emulation.setCPUThrottlingRate", { rate });
          for (let repeat = -1; repeat < 3; repeat += 1) {
            const pages = await page.evaluate(async ({ reverse, partition }) => {
              type Probe = typeof import("../feed/parse") & { shape: (snapshot: unknown) => unknown };
              const g = globalThis as unknown as { historyBefore: Probe; historyAfter: Probe; historyLines: string[] };
              const cfg = { engine: "codex", fmt: "codex", showSvc: false, lineFilter: "" } as const;
              const probes = [g.historyBefore, g.historyAfter];
              const sessions = probes.map(p => p.createFeedSession(cfg));
              const lines = g.historyLines;
              const sizes = partition === "4-MiB" ? lines.map(line => new TextEncoder().encode(line).length + 1) : [];
              const older = (end: number): number => {
                if (partition === "300-lines") return Math.max(0, end - 300);
                let start = end, bytes = 0;
                while (start > 0 && (bytes + sizes[start - 1] <= 4 * 1024 * 1024 || start === end)) bytes += sizes[--start];
                return start;
              };
              let start = older(lines.length);
              sessions.forEach(s => s.feed(lines.slice(start), start));
              const tasks: { start: number; duration: number }[] = [];
              const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => ({ start: e.startTime, duration: e.duration }))));
              observer.observe({ type: "longtask" });
              const wait = () => new Promise(resolve => setTimeout(resolve, 20));
              const rows = [];
              while (start > 0) {
                const old = start; start = older(start);
                const window = lines.slice(start);
                const samples: unknown[] = [], snapshots: unknown[] = [];
                for (const index of reverse ? [1, 0] : [0, 1]) {
                  const stats = probes[index].codexHistoryStats?.(sessions[index]);
                  await wait();
                  const t = performance.now();
                  snapshots[index] = sessions[index].feed(window, start);
                  const end = performance.now();
                  await wait();
                  const after = probes[index].codexHistoryStats?.(sessions[index]);
                  const delta = after && stats ? Object.fromEntries(["rawLines", "rawBytes", "effectChecks", "effectVisits", "rowPatches", "decodeMs", "replayMs", "verifyMs", "projectionMs"].map(key => [key, after[key as keyof typeof after] as number - (stats[key as keyof typeof stats] as number)])) : null;
                  samples[index] = { ms: end - t, longTasks: tasks.filter(e => e.start < end && e.start + e.duration > t).map(e => e.duration), delta,
                    joins: probes[index].feedJoinStats(sessions[index]), retained: after ? { effects: after.effects, slots: after.slots, versions: after.versions, frontier: after.frontier, checkpointBytes: after.checkpointBytes, resets: after.resets, replayByDependency: after.replayByDependency } : null };
                }
                const equal = JSON.stringify(probes[0].shape(snapshots[0])) === JSON.stringify(probes[1].shape(snapshots[1]));
                rows.push({ start, incoming: old - start, window: window.length, before: samples[0], after: samples[1], equal });
                await wait();
              }
              observer.disconnect();
              return rows;
            }, { reverse: repeat % 2 === 1, partition });
            expect(pages.every(row => row.equal)).toBe(true);
            if (repeat >= 0) {
              readings.push({ fixture: fixture.label, lines: lines.length, bytes: bytes.length, sha256, rate, partition, repeat, pages });
              fs.mkdirSync("evidence/codex-history", { recursive: true });
              fs.writeFileSync("evidence/codex-history/parser.json", JSON.stringify({ base, candidate, sourceHashes, browser: browser.version(), readings }, null, 2) + "\n");
            }
          }
        }
      }
      await context.close();
      // Retention is sampled separately, after timing, in one fresh page per
      // implementation. Raw input is loaded before the empty-page reading.
      const memory = [];
      for (const fixture of manifest) for (const index of [0, 1]) {
        const isolated = await browser.newContext();
        try {
          const page = await isolated.newPage();
          await page.addScriptTag({ content: bundles[index] });
          const bytes = "source" in fixture ? fs.readFileSync(fixture.source) : Buffer.from(fixture.lines.join("\n") + "\n");
          await page.evaluate(lines => { (globalThis as unknown as { historyLines: string[] }).historyLines = lines; }, bytes.toString("utf8").trimEnd().split("\n"));
          const client = await isolated.newCDPSession(page);
          await client.send("HeapProfiler.collectGarbage");
          const before = await client.send("Runtime.getHeapUsage");
          const counts = await page.evaluate(({ index }) => {
            type Parser = typeof import("../feed/parse");
            const g = globalThis as unknown as { historyBefore: Parser; historyAfter: Parser; historyLines: string[]; retainedHistory: import("../feed/parse").FeedSession };
            const parser = index ? g.historyAfter : g.historyBefore;
            const session = parser.createFeedSession({ engine: "codex", fmt: "codex", showSvc: false, lineFilter: "" });
            const lines = g.historyLines;
            let start = Math.max(0, lines.length - 300);
            session.feed(lines.slice(start), start);
            while (start > 0) { start = Math.max(0, start - 300); session.feed(lines.slice(start), start); }
            g.retainedHistory = session;
            return parser.codexHistoryStats?.(session) ?? null;
          }, { index });
          await client.send("HeapProfiler.collectGarbage");
          const after = await client.send("Runtime.getHeapUsage");
          memory.push({ fixture: fixture.label, implementation: index ? "after" : "before", emptyBytes: before.usedSize, retainedBytes: after.usedSize, sessionDeltaBytes: after.usedSize - before.usedSize,
            counts: counts ? { effects: counts.effects, slots: counts.slots, versions: counts.versions, frontier: counts.frontier, checkpointBytes: counts.checkpointBytes } : null });
        } finally { await isolated.close(); }
      }
      fs.writeFileSync("evidence/codex-history/memory.json", JSON.stringify({ base, candidate, sourceHashes, memory }, null, 2) + "\n");
    } finally { await browser.close(); }
  }, 600_000);
});

describe("Codex history paging rendered parity", () => {
  browserTest("Codex history paging: desktop and phone preserve rows, open calls and the scroll anchor", async () => {
    const out = path.resolve(".artifacts/codex-history/rendered"); fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const readings = [];
    try {
      for (const width of [1440, 390]) {
        const browser = await chromium.launch({ ...LAUNCH, ...(width === 1440 ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {}) });
        try { for (const locale of ["en", "uk"] as const) {
        const viewport = { width, height: width === 390 ? 844 : 900 };
        const suffix = `case=codex-history&records=1277&page=300&window=300&latency=0&lang=${locale}`;
        const { page, context, pageErrors } = await openFixture(browser, `${served.base}?${suffix}`, viewport, "dark", locale, "reduce", width === 390);
        try {
          await page.locator('[data-evidence-case="codex-history"] [data-feed-key]').first().waitFor();
          await page.waitForFunction(() => document.querySelector('[data-log-feed-scroller]')?.getAttribute("data-tail-lines-start") !== null);
          await page.evaluate(() => { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; } });
          await page.screenshot({ path: path.join(out, `tail-${width}-${locale}.png`) });
          const openKey = await page.evaluate(() => {
            const total = (window as unknown as { llvHistory: { total(): number } }).llvHistory.total();
            const key = `row:${total - 1}:0`;
            document.querySelector(`[data-feed-key="${key}"]`)?.setAttribute("data-original-open-call", "true");
            return key;
          });
          const top = () => page.locator(`[data-feed-key="${openKey}"]`).evaluate(node => node.getBoundingClientRect().top);
          const beforeY = await top();
          const olderStart = await page.evaluate(async () => {
            const control = (window as unknown as { llvHistory: { loadOlder(): Promise<number>; start(): number } }).llvHistory;
            await control.loadOlder(); return control.start();
          });
          await page.waitForFunction(start => Number(document.querySelector('[data-log-feed-scroller]')?.getAttribute("data-tail-lines-start")) === start, olderStart);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const drift = Math.abs(await top() - beforeY);
          expect(drift).toBeLessThan(2);
          expect(await page.locator(`[data-feed-key="${openKey}"][data-original-open-call]`).count()).toBe(1);
          while (await page.evaluate(() => (window as unknown as { llvHistory: { start(): number } }).llvHistory.start()) > 0) {
            await page.evaluate(() => (window as unknown as { llvHistory: { loadOlder(): Promise<number> } }).llvHistory.loadOlder());
            await page.waitForTimeout(30);
          }
          const reveal = async () => {
            for (let i = 0; i < 100; i += 1) {
              await page.locator('[data-log-feed-scroller]').focus();
              await page.keyboard.press("Home");
              await page.waitForTimeout(20);
              if (await page.getByText(translate(locale, "feed.startOfConvo"), { exact: true }).isVisible()
                && await page.locator('[data-log-feed-scroller]').evaluate(node => node.scrollTop < 2)) return;
            }
            throw new Error("history start was not revealed");
          };
          await reveal();
          const pagedRows = await page.locator('[data-feed-key]').evaluateAll(nodes => nodes.map(node => ({ key: node.getAttribute("data-feed-key"), kind: node.getAttribute("data-feed-kind"), text: node.textContent })));
          expect(await page.locator(`[data-feed-key="${openKey}"][data-original-open-call]`).count()).toBe(1);
          await page.screenshot({ path: path.join(out, `start-${width}-${locale}.png`) });
          expect(await page.locator('[data-user-bubble]').filter({ hasText: "Inspect the fixture" }).count()).toBe(1);
          // The turn the older pages were joined at; the last block is the call still open.
          const group = page.locator('[data-feed-kind="block"]').nth(-2);
          await group.locator("[data-block-line]").click();
          await group.locator("[data-call] > .tl-body > button").last().click();
          await group.evaluate(node => node.scrollIntoView({ block: "start" }));
          expect(await group.innerText()).toContain("second");
          await page.evaluate(() => { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; } });
          await page.screenshot({ path: path.join(out, `seam-expanded-${width}-${locale}.png`) });
          expect(pageErrors).toEqual([]);
          await page.goto(`${served.base}?${suffix}&window=100000`);
          await page.locator('[data-feed-key]').first().waitFor();
          await reveal();
          const fullRows = await page.locator('[data-feed-key]').evaluateAll(nodes => nodes.map(node => ({ key: node.getAttribute("data-feed-key"), kind: node.getAttribute("data-feed-kind"), text: node.textContent })));
          expect(pagedRows).toEqual(fullRows);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          readings.push({ width, locale, rows: pagedRows.length, equality: true, anchorDrift: drift, openCallRetained: true, expandedOutput: true });
        } finally { await context.close(); }
        } } finally { await browser.close(); }
      }
      fs.mkdirSync("evidence/codex-history", { recursive: true });
      fs.writeFileSync("evidence/codex-history/rendered.json", JSON.stringify(readings, null, 2) + "\n");
    } finally { served.stop(); }
  }, 240_000);
});

describe("native send paint audit", () => {
  // Explicit native opt-in: an ordinary browser run needs no installed engines.
  const nativeTest = browserCase(process.env.LLV_NATIVE_SEND_PAINT_TEST === "1");
  nativeTest("20 sends per engine, delay and scheduling control through native transcripts", async () => {
    const binaries = { codex: process.env.LLV_CODEX_BINARY, claude: process.env.LLV_CLAUDE_BINARY };
    for (const [engine, binary] of Object.entries(binaries)) {
      if (!binary || !path.isAbsolute(binary) || !fs.existsSync(binary)) throw new Error(`LLV_${engine.toUpperCase()}_BINARY must name an installed absolute executable`);
    }
    const out = path.resolve(process.env.SEND_PAINT_OUT ?? ".artifacts/send-paint");
    fs.mkdirSync(out, { recursive: true });
    // Short owned paths also keep Chromium and the runtime's Unix sockets short.
    const directory = fs.mkdtempSync(path.join("/var/tmp", "send-paint-"));
    const originalEnv = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
    const { startNativeCodexRuntime } = await import("@/lib/runtime/fixtures/nativeCodexRuntime");
    const { createLogTailEventStream, parseLogStreamSubs } = await import("@/lib/logTailStream");
    const { readDeliveryProgress } = await import("@/lib/runtime/deliveryProgress");
    const { deliveryDedupToken } = await import("@/lib/runtime/deliveryDedup");
    const now = () => performance.timeOrigin + performance.now();
    const wait = async (done: () => Promise<boolean>) => {
      const deadline = Date.now() + 30_000;
      while (!await done()) {
        if (Date.now() >= deadline) throw new Error("native send paint condition timed out");
        await Bun.sleep(25);
      }
    };
    type Sample = Record<string, number | string | null> & {
      source: string; engine: string; delay_ms: number; trial: number;
      post_ms: number; canonical_frame_ms: number;
    };
    const samples: Sample[] = [];
    const frames: Array<{ frame: string; canonicalRows: number; overflowX: number; visible: boolean }> = [];
    const keys = new Set<string>();
    const persist = () => {
      fs.writeFileSync(path.join(out, "samples.json"), JSON.stringify(samples, null, 2) + "\n");
      if (samples.length) {
        const columns = Object.keys(samples[0]);
        fs.writeFileSync(path.join(out, "samples.csv"), [columns.join(","), ...samples.map(row => columns.map(column => row[column] ?? "").join(","))].join("\n") + "\n");
      } else fs.writeFileSync(path.join(out, "samples.csv"), "");
      fs.writeFileSync(path.join(out, "frames.json"), JSON.stringify(frames, null, 2) + "\n");
    };
    persist();
    fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify({ status: "incomplete", expectedSamples: 160 }) + "\n");
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"], env: { ...process.env, TMPDIR: directory } });
      for (const engine of ["claude", "codex"] as const) {
        const runtime = engine === "claude"
          ? await startNativeCodexRuntime(path.join(directory, engine), binaries.claude!, { engine })
          : await startNativeCodexRuntime(path.join(directory, engine), binaries.codex!);
        const timer = setInterval(() => runtime.provider.completeNext(), 5);
        try {
          const warm = await runtime.handle(new Request("http://localhost/api/runtime/send", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: runtime.conversationId, idempotencyKey: "native-paint-warmup", text: "Warm up the native fixture.", policy: "interrupt-active" }) }));
          expect(warm.ok).toBe(true);
          await wait(async () => fs.existsSync(runtime.artifactPath) && (await runtime.host().health()).status === "idle" && (await runtime.receipts()).some(receipt => receipt.status === "delivered"));
          let lastNativeAt = 0;
          let previousText = "Warm up the native fixture.";
          for (const source of ["before", "after"] as const) {
            const runOut = path.join(out, `${source}-${engine}`);
            fs.mkdirSync(runOut, { recursive: true });
            const wire: Array<{ ingress: number; key: string; operationId: string; status: number }> = [];
            const publications: Array<{ at: number; text: string }> = [];
            const served = await serveEvidenceFixture(runOut, "scripts/capture-composer-payloads.fixture.tsx", {
              "/fixture/receipts": async () => Response.json(await runtime.receipts()),
              "/api/log/provenance": async () => {
                const receipts = await runtime.receipts();
                const messages = engine === "claude" ? Object.fromEntries(runtime.ledger.load(runtime.threadId)
                  .filter(row => row.delivered && row.engineMessageId).map(row => [row.engineMessageId, {
                    origin: "operator", submissionId: receipts.find(receipt => receipt.operationId === row.entry.id)?.idempotencyKey,
                  }])) : {};
                return Response.json({ messages, occurrences: [], submissions: Object.fromEntries(receipts.map(receipt => [deliveryDedupToken(receipt.operationId), receipt.idempotencyKey])) });
              },
              "/api/logs/stream": (request: Request) => {
                const subs = parseLogStreamSubs(new URL(request.url).searchParams.get("subs"));
                const stream = createLogTailEventStream(subs, request.signal, artifact => artifact === runtime.artifactPath);
                return new Response(stream.pipeThrough(new TransformStream({ transform(chunk, controller) {
                  publications.push({ at: now(), text: new TextDecoder().decode(chunk) });
                  controller.enqueue(chunk);
                } })), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
              },
              "/api/runtime/send": async (request: Request) => {
                const ingress = now();
                const body = await request.clone().json();
                const response = await runtime.handle(request);
                const answer = await response.clone().json();
                wire.push({ ingress, key: body.idempotencyKey, operationId: answer.operationId, status: response.status });
                return response;
              },
            }, { serialComposerPrerequisites: source === "before" });
            try {
              for (const delay of [0, 500]) for (let trial = 0; trial < 20; trial++) {
                const text = `Native paint ${source} ${engine} ${delay} sample ${trial}.`;
                const query = new URLSearchParams({ runtime: "journal", "native-paint": "1", engine, card: runtime.conversationId, path: runtime.artifactPath });
                const { context, page, pageErrors } = await openFixture(browser, `${served.base}?${query}`, { width: 1280, height: 900 }, "dark", "en");
                try {
                  await page.waitForSelector("textarea");
                  await page.waitForFunction(() => window.nativePaintReady);
                  // The feed must have consumed the preceding native record
                  // before click timing starts in this fresh browser context.
                  await page.getByText(previousText, { exact: true }).first().waitFor({ state: "visible" });
                  await page.evaluate(({ text, delay }) => window.armNativePaintAudit(text, delay), { text, delay });
                  await page.fill("textarea", text);
                  await page.click('button[type="submit"]');
                  await page.waitForFunction(() => Boolean(window.nativePaintAudit?.canonicalFrame), undefined, { timeout: 30_000 });
                  await wait(async () => (await runtime.host().health()).status === "idle");
                  const reading = await page.evaluate(() => window.nativePaintAudit!);
                  const mark = (value: number | undefined) => {
                    expect(Number.isFinite(value)).toBe(true);
                    return value!;
                  };
                  const click = mark(reading.click);
                  expect(reading.key).toBeDefined();
                  expect(keys.has(reading.key!)).toBe(false);
                  keys.add(reading.key!);
                  const requests = wire.filter(request => request.key === reading.key);
                  expect(requests).toHaveLength(1);
                  const request = requests[0];
                  expect(request.status).toBeLessThan(300);
                  const native = fs.readFileSync(runtime.artifactPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
                    .filter(row => engine === "claude" ? row.type === "user" && JSON.stringify(row.message?.content).includes(text)
                      : row.type === "response_item" && row.payload?.role === "user" && JSON.stringify(row.payload.content).includes(text));
                  expect(native).toHaveLength(1);
                  const nativeAt = mark(Date.parse(native[0].timestamp));
                  expect(nativeAt).toBeGreaterThanOrEqual(lastNativeAt);
                  lastNativeAt = nativeAt;
                  const publication = publications.find(chunk => chunk.at >= click && chunk.text.includes(text));
                  const progress = readDeliveryProgress([request.operationId]).get(request.operationId);
                  expect(progress?.originalKey).toBe(reading.key);
                  const phase = (name: string) => mark(Date.parse(progress?.phaseHistory?.find(phase => phase.phase === name)?.at ?? ""));
                  const manager = reading.prerequisites.filter(hop => hop.kind === "manager");
                  const bridge = reading.prerequisites.filter(hop => hop.kind === "bridge");
                  expect(manager).toHaveLength(1);
                  expect(bridge).toHaveLength(engine === "codex" ? 1 : 0);
                  expect(mark(reading.request)).toBeGreaterThanOrEqual(manager[0].end);
                  if (engine === "codex") {
                    expect(mark(reading.request)).toBeGreaterThanOrEqual(bridge[0].end);
                    if (source === "before") expect(manager[0].start).toBeGreaterThanOrEqual(bridge[0].end);
                    else if (delay) expect(manager[0].start).toBeLessThan(bridge[0].end);
                  }
                  expect(mark(reading.browserChunk)).toBeGreaterThanOrEqual(mark(publication?.at));
                  expect(mark(reading.canonicalFrame)).toBeGreaterThanOrEqual(mark(reading.browserChunk));
                  expect(reading.canonicalRows).toBe(1);
                  expect(reading.overflowX).toBe(0);
                  expect(reading.visible).toBe(true);
                  expect(pageErrors).toEqual([]);
                  previousText = text;
                  samples.push({ source, engine, delay_ms: delay, trial, click_utc: new Date(click).toISOString(),
                    post_ms: mark(reading.request) - click, handler_ms: request.ingress - click,
                    queued_ms: phase("queued") - click, dispatching_ms: phase("dispatching") - click,
                    native_ms: nativeAt - click, echo_ms: mark(Date.parse(progress?.engineEchoAt ?? "")) - click,
                    server_chunk_ms: mark(publication?.at) - click, browser_chunk_ms: mark(reading.browserChunk) - click,
                    canonical_frame_ms: mark(reading.canonicalFrame) - click, optimistic_frame_ms: mark(reading.optimisticFrame) - click,
                    bridge_start_ms: bridge[0] ? bridge[0].start - click : null, bridge_end_ms: bridge[0] ? bridge[0].end - click : null,
                    seat_start_ms: manager[0].start - click, seat_end_ms: manager[0].end - click,
                  });
                  if (trial === 0) {
                    const frame = `${source}-${engine}-${delay}.png`;
                    await page.screenshot({ path: path.join(out, frame) });
                    frames.push({ frame, canonicalRows: reading.canonicalRows!, overflowX: reading.overflowX!, visible: reading.visible! });
                  }
                  persist();
                } catch (error) {
                  await page.screenshot({ path: path.join(runOut, "failure.png") }).catch(() => {});
                  fs.writeFileSync(path.join(runOut, "failure.json"), JSON.stringify({
                    error: String(error), audit: await page.evaluate(() => window.nativePaintAudit ?? null).catch(() => null),
                  }, null, 2));
                  throw error;
                } finally { await context.close(); }
              }
            } finally { served.stop(); }
            console.log(`native send paint: ${source} ${engine}: 40 samples`);
          }
          // Re-read the completed transcript: later turns must not duplicate an
          // earlier send after its initial canonical checkpoint.
          const transcript = fs.readFileSync(runtime.artifactPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
          for (const row of samples.filter(row => row.engine === engine)) {
            const text = `Native paint ${row.source} ${engine} ${row.delay_ms} sample ${row.trial}.`;
            expect(transcript.filter(record => engine === "claude" ? record.type === "user" && JSON.stringify(record.message?.content).includes(text)
              : record.type === "response_item" && record.payload?.role === "user" && JSON.stringify(record.payload.content).includes(text))).toHaveLength(1);
          }
        } finally { clearInterval(timer); await runtime.close(); }
      }
      expect(samples).toHaveLength(160);
      const percentile = (rows: number[], p: number) => {
        rows.sort((a, b) => a - b);
        const index = (rows.length - 1) * p;
        const lower = Math.floor(index);
        return rows[lower] + (rows[Math.ceil(index)] - rows[lower]) * (index - lower);
      };
      const summary = ["codex", "claude"].flatMap(engine => [0, 500].flatMap(delay => ["before", "after"].map(source => {
        const group = samples.filter(row => row.engine === engine && row.delay_ms === delay && row.source === source);
        expect(group).toHaveLength(20);
        return { source, engine, delay_ms: delay, count: group.length,
          post_p50_ms: percentile(group.map(row => row.post_ms), 0.5), post_p95_ms: percentile(group.map(row => row.post_ms), 0.95),
          canonical_frame_p50_ms: percentile(group.map(row => row.canonical_frame_ms), 0.5), canonical_frame_p95_ms: percentile(group.map(row => row.canonical_frame_ms), 0.95) };
      })));
      fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
      console.log(JSON.stringify(summary));
    } finally {
      await browser?.close();
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 360_000);
});


describe("parallel question failure and retry", () => {
  browserTest("the saved question, reason and Retry remain visible on phone and desktop", async () => {
    const out = path.resolve(".artifacts/parallel-question");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    // Chromium's singleton socket has a Unix path-length bound. The directory
    // handle keeps its temporary files in this test's isolated scratch root.
    const chromeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-chrome-"));
    const chromeDir = fs.openSync(chromeTmp, "r");
    const browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"],
      env: { ...process.env, TMPDIR: process.platform === "linux" ? `/proc/${process.pid}/fd/${chromeDir}` : chromeTmp } });
    const readings: unknown[] = [];
    try {
      for (const width of [390, 1280]) for (const scheme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) {
        const { page, context, pageErrors } = await openFixture(browser, `${served.base}?case=parallel-failure&lang=${lang}`, { width, height: 900 }, scheme, lang, "reduce", width === 390);
        try {
          let calls = 0;
          await page.route("**/api/orchestrator/ghost", async route => {
            if (route.request().method() !== "POST") return route.fulfill({ json: { lines: [], missing: false } });
            const body = route.request().postDataJSON();
            expect(body).toEqual({ retryAskId: "deputy_failure", clientRequestId: "deputy_retry_deputy_failure_1" });
            calls++;
            if (calls === 1) return route.fulfill({ status: 409, json: { error: lang === "uk" ? "Попереднє надсилання ще перевіряється." : "The previous delivery is still being checked." } });
            return route.fulfill({ json: { ok: true, deputy: { askId: "deputy_failure", seatConversationId: "conversation_seat", deputyConversationId: "conversation_parallel",
              ask: { text: lang === "uk" ? "Поясни причину збою в паралельному запитанні та перевір, чи збереглося вкладення." : "Explain why the parallel question failed and check whether the attachment was preserved.", images: 1, sender: null, origin: { kind: "operator" } },
              state: "pending", startedAt: "2026-10-15T20:36:13.000Z", outcome: null, attempt: 1, touched: {}, result: null } } });
          });
          const retry = page.locator("[data-deputy-retry]");
          await retry.waitFor();
          const inspect = async (state: string) => {
            const reading = await page.evaluate(() => {
              const bounds = (selector: string) => { const element = document.querySelector(selector); if (!element) return null; const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, text: element.textContent }; };
              return { question: bounds("[data-deputy-head]"), reason: bounds("[data-deputy-failure]"), retry: bounds("[data-deputy-retry]"),
                alert: bounds("[role=alert]"), overflow: document.documentElement.scrollWidth - innerWidth, width: innerWidth };
            });
            expect(reading.overflow).toBe(0);
            for (const box of [reading.question, reading.reason, reading.retry].filter(Boolean)) {
              expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.right).toBeLessThanOrEqual(width); expect(box!.bottom).toBeLessThanOrEqual(900);
            }
            readings.push({ scheme, lang, state, ...reading });
            await page.screenshot({ path: path.join(out, `${width}-${scheme}-${lang}-${state}.png`) });
          };
          await inspect("failed");
          await retry.click();
          await page.locator("[role=alert]").waitFor();
          await inspect("retry-refused");
          await retry.click();
          await page.locator('[data-deputy-state="pending"]').waitFor();
          await inspect("starting");
          expect(calls).toBe(2); expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence/parallel-question", { recursive: true });
      fs.writeFileSync("evidence/parallel-question/readings.json", JSON.stringify(readings, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); fs.closeSync(chromeDir); fs.rmSync(chromeTmp, { recursive: true, force: true }); }
  }, 60_000);
});

/*
 * Optimistic UI, audit B3: the conversation's structured attention card shows
 * the operator's answer on the press (the controls give way to «Answered: …»),
 * and a refusal brings the buttons back with the reason in the card's own
 * alert. Rendered through the production `ConversationAttention`, in both
 * languages and themes, at 1440, 768 and 390; the readings are measured from
 * text ranges and go to `evidence/optimistic-ui/attention-answer.json`.
 */
describe("attention answer shows at once and a refusal brings the card back", () => {
  browserTest("Allow once and a chosen option read whole while the answer is out, and the refusal names its reason", async () => {
    const out = path.resolve(".artifacts/attention-answer");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const chromeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "attention-chrome-"));
    const chromeDir = fs.openSync(chromeTmp, "r");
    const browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"],
      env: { ...process.env, TMPDIR: process.platform === "linux" ? `/proc/${process.pid}/fd/${chromeDir}` : chromeTmp } });
    const readings: Record<string, unknown> = {};
    const failures: string[] = [];
    try {
      for (const width of [1440, 768, 390]) for (const scheme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) for (const kind of ["permission", "question"] as const) {
        const key = `${kind}-${width}-${lang}-${scheme}`;
        const { page, context, pageErrors } = await openFixture(browser, `${served.base}?case=attention-answer&kind=${kind}&lang=${lang}`, { width, height: 900 }, scheme, lang, "reduce", width === 390);
        try {
          const refusal = lang === "uk" ? "Хост відхилив відповідь: запит уже закрито." : "The host refused the answer: the request is already closed.";
          const posts: unknown[] = [];
          let release: () => void = () => undefined;
          const held = new Promise<void>((resolve) => { release = resolve; });
          await page.route("**/api/runtime/answer", async route => {
            posts.push(route.request().postDataJSON());
            await held;
            await route.fulfill({ status: 409, json: { error: refusal } });
          });
          await page.locator("[data-attention-kind]").waitFor();
          const label = kind === "permission"
            ? translate(lang, "runtime.attention.allowOnce")
            : lang === "uk" ? "Лишити поточну назву й перебазувати на main перед злиттям" : "Keep the current branch name and rebase onto main before the merge";
          const answeredText = translate(lang, "runtime.attention.answered", { answer: label });
          const measure = () => page.evaluate(() => {
            const card = document.querySelector("[data-attention-kind]")!.getBoundingClientRect();
            const whole = (element: Element | null) => {
              if (!element) return null;
              const rects: DOMRect[] = [];
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const range = document.createRange(); range.selectNodeContents(node);
                rects.push(...[...range.getClientRects()].filter(r => r.width > 0));
              }
              return { text: element.textContent, left: Math.min(...rects.map(r => r.left)), right: Math.max(...rects.map(r => r.right)), top: Math.min(...rects.map(r => r.top)), bottom: Math.max(...rects.map(r => r.bottom)), lines: new Set(rects.map(r => Math.round(r.top))).size };
            };
            const buttons = [...document.querySelectorAll("[data-attention-kind] button")].filter(b => !b.hasAttribute("data-attention-dismiss"));
            return {
              width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
              card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom },
              answered: whole(document.querySelector("[data-attention-answered]")),
              alert: whole(document.querySelector("[role=alert]")),
              buttons: buttons.map(b => ({ text: b.textContent?.trim(), disabled: (b as HTMLButtonElement).disabled })),
            };
          });
          const insideCard = (box: { left: number; right: number; top: number; bottom: number } | null, reading: Awaited<ReturnType<typeof measure>>) =>
            Boolean(box && box.left >= reading.card.left - 0.5 && box.right <= reading.card.right + 0.5 && box.top >= reading.card.top - 0.5 && box.bottom <= reading.card.bottom + 0.5 + 40);

          await page.screenshot({ path: path.join(out, `${key}-open.png`) });
          if (kind === "permission") await page.getByRole("button", { name: label, exact: true }).click();
          else await page.getByRole("button", { name: label }).click();
          await page.locator("[data-attention-answered]").waitFor();
          const answered = await measure();
          await page.screenshot({ path: path.join(out, `${key}-answered.png`) });
          if (answered.answered?.text !== answeredText) failures.push(`${key}: the answered line reads ${JSON.stringify(answered.answered?.text)}`);
          if (answered.buttons.length !== 0) failures.push(`${key}: ${answered.buttons.length} buttons stay beside the answered line`);
          if (!insideCard(answered.answered, answered)) failures.push(`${key}: the answered line leaves its card`);
          if (answered.overflow > 0) failures.push(`${key}: the page overflows by ${answered.overflow}`);
          if (posts.length !== 1) failures.push(`${key}: ${posts.length} answers sent while the first is out`);

          release();
          await page.locator("[role=alert]").waitFor();
          await page.locator("[data-attention-answered]").waitFor({ state: "detached" });
          const refused = await measure();
          await page.screenshot({ path: path.join(out, `${key}-refused.png`) });
          if (refused.alert?.text !== refusal) failures.push(`${key}: the refusal reads ${JSON.stringify(refused.alert?.text)}`);
          if (refused.buttons.length === 0 || refused.buttons.some(b => b.disabled)) failures.push(`${key}: the buttons are not back: ${JSON.stringify(refused.buttons)}`);
          if (refused.alert && (refused.alert.left < 0 || refused.alert.right > refused.width)) failures.push(`${key}: the refusal leaves the viewport`);
          if (refused.overflow > 0) failures.push(`${key}: the page overflows by ${refused.overflow} after the refusal`);
          if (pageErrors.length) failures.push(`${key}: page errors ${pageErrors.join(" | ")}`);
          readings[key] = { answeredLine: answered.answered, buttonsWhileOut: answered.buttons.length, sent: posts.length, refusalLine: refused.alert, buttonsBack: refused.buttons };
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence/optimistic-ui", { recursive: true });
      fs.writeFileSync("evidence/optimistic-ui/attention-answer.json", JSON.stringify({ failures, readings }, null, 2) + "\n");
      expect(failures).toEqual([]);
    } finally { await browser.close(); served.stop(); fs.closeSync(chromeDir); fs.rmSync(chromeTmp, { recursive: true, force: true }); }
  }, 600_000);
});


describe("seat inbox attribution", () => {
  browserTest("four combined parts render their own bubbles in both languages and themes", async () => {
    const subject = await import("@/lib/runtime/inboxBatch").catch(() => null);
    expect(subject?.composeBatch).toBeFunction();
    const { composeBatch } = subject!;
    const { structuredContent } = await import("@/lib/runtime/structuredContent");
    const { claudeMessageProvenance } = await import("@/lib/runtime/claudeMessageProvenance");
    const texts = ["Keep the release on hold.", "First saved answer: use the short form.", "Second saved answer: keep the original words.", "Review complete: the checks passed."];
    const batch = composeBatch(texts.map((text, i) => ({ entry: { id: `render-${i}`, ...structuredContent(text, []),
      origin: i < 3 ? { kind: "operator" as const } : { kind: "agent" as const, role: "reviewer" } },
      admittedAt: `2026-10-17T06:00:0${i}.000Z`, eventSeq: i, priority: i === 0 }))).entry;
    const messages = claudeMessageProvenance("/fixtures/seat-inbox.jsonl", {
      ledger: { load: () => [{ entry: batch, delivered: true, engineMessageId: "inbox-render-uuid", disposition: "turn-started" }] } as never,
      registrySnapshot: () => ({ deliveryOperationOwners: {} } as never),
    });
    const out = path.resolve(".artifacts/seat-inbox"); fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const chromeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-chrome-"));
    const chromeDir = fs.openSync(chromeTmp, "r");
    let browser: Browser | null = null;
    const evidence: Record<string, unknown> = {};
    try {
      browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"],
        env: { ...process.env, TMPDIR: process.platform === "linux" ? `/proc/${process.pid}/fd/${chromeDir}` : chromeTmp } });
      for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) {
        const id = `${width}-${theme}-${lang}`;
        const payload = encodeURIComponent(JSON.stringify({ text: batch.content!.text, messages }));
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=seat-inbox&lang=${lang}&batch=${payload}`, { width, height: 900 }, theme, lang);
        try {
          await page.waitForSelector("[data-inbox-member]");
          const rows = page.locator("[data-inbox-member]");
          expect(await rows.count()).toBe(4);
          for (const [i, text] of texts.entries()) expect(await rows.nth(i).innerText()).toContain(text);
          expect(await page.locator("body").innerText()).not.toContain("messages arrived while you were working");
          const measurement = await page.evaluate(() => ({ rows: document.querySelectorAll("[data-inbox-member]").length,
            overflowX: document.documentElement.scrollWidth - innerWidth, text: document.querySelector("main")?.textContent }));
          expect(measurement.overflowX).toBeLessThanOrEqual(1);
          expect(pageErrors).toEqual([]);
          evidence[id] = measurement;
          await page.screenshot({ path: path.join(out, `${id}.png`), fullPage: true });
        } finally { await context.close(); }
      }
      fs.mkdirSync("evidence", { recursive: true });
      fs.writeFileSync("evidence/seat-inbox-render.json", JSON.stringify(evidence, null, 2) + "\n");
    } finally { await browser?.close(); served.stop(); fs.closeSync(chromeDir); fs.rmSync(chromeTmp, { recursive: true, force: true }); }
  }, 60_000);
});


describe("streamed composer attachments", () => {
  browserTest("100 MiB upload progress, failure, retry and completed reference on desktop and phone", async () => {
    const out = path.resolve(".artifacts/composer-attachments");
    const evidence = path.resolve("evidence/composer-attachments");
    fs.mkdirSync(out, { recursive: true }); fs.mkdirSync(evidence, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    // Keep Chromium's socket path short while its files stay in this stage's
    // own scratch root. Only Chromium uses the directory-descriptor alias.
    const scratchFd = process.platform === "linux" && process.env.TMPDIR ? fs.openSync(process.env.TMPDIR, "r") : undefined;
    const launch = { ...LAUNCH, ...(scratchFd !== undefined ? { env: { ...process.env, TMPDIR: `/proc/${process.pid}/fd/${scratchFd}` } } : {}) };
    let browser: Browser | undefined;
    let browserWidth = 1280;
    const readings: Record<string, unknown> = {};
    try {
      browser = await chromium.launch({ ...launch, ignoreDefaultArgs: ["--hide-scrollbars"] });
      for (const width of [1280, 390]) for (const scheme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) {
        if (width !== browserWidth) {
          await browser.close(); browser = await chromium.launch(launch); browserWidth = width;
        }
        const name = `${width}-${scheme}-${lang}`;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=lifecycle&lang=${lang}`,
          { width, height: width === 390 ? 844 : 700 }, scheme, lang, "no-preference", width === 390);
        try {
          await page.waitForSelector('input[type="file"]', { state: "attached" });
          await page.evaluate(() => {
            type Upload = { upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void }; onerror?: () => void; onload?: () => void; responseText: string; status: number };
            const state = window as unknown as { uploads: Upload[]; sent?: { files?: { name: string; base64: string; upload?: { bytes: number } }[] } };
            state.uploads = [];
            class UploadRequest {
              upload = {}; status = 200; responseText = "";
              open() {} setRequestHeader() {} abort() {}
              send(file: File) {
                if (!(file instanceof File) || file.size !== 100 * 1024 * 1024) throw new Error("expected original 100 MiB File");
                state.uploads.push(this);
              }
            }
            Object.defineProperty(window, "XMLHttpRequest", { value: UploadRequest, configurable: true });
            const original = window.fetch;
            Object.defineProperty(window, "fetch", { configurable: true, value: (input: RequestInfo | URL, init?: RequestInit) => {
              if (String(input) === "/api/runtime/send" && init?.method === "POST") state.sent = JSON.parse(String(init.body));
              return original(input, init);
            } });
            const transfer = new DataTransfer();
            transfer.items.add(new File([new Uint8Array(100 * 1024 * 1024)], "recording.ogg", { type: "audio/ogg" }));
            const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
            picker.files = transfer.files; picker.dispatchEvent(new Event("change", { bubbles: true }));
          });
          await page.waitForFunction(() => (window as unknown as { uploads: unknown[] }).uploads.length === 1);
          await page.evaluate(() => {
            const state = window as unknown as { uploads: { upload: { onprogress: (event: unknown) => void } }[] };
            state.uploads[0]!.upload.onprogress({ lengthComputable: true, loaded: 37, total: 100 });
          });
          await page.waitForSelector('[role="progressbar"][aria-valuenow="37"]');
          await page.screenshot({ path: path.join(out, `${name}-progress.png`) });
          const progress = await page.locator('[role="progressbar"]').boundingBox();
          expect(progress).not.toBeNull();
          expect(progress!.y + progress!.height).toBeLessThanOrEqual(width === 390 ? 844 : 700);
          await page.evaluate(() => (window as unknown as { uploads: { onerror: () => void }[] }).uploads[0]!.onerror());
          await page.waitForSelector('[data-testid="attachment-tile"][data-status="error"]');
          await page.screenshot({ path: path.join(out, `${name}-failed.png`) });
          await page.locator('[data-testid="attachment-tile"] button').filter({ has: page.locator('svg') }).first().evaluate((element) => {
            // Pick by the attachment's retry label, independently of locale.
            const tile = element.closest('[data-testid="attachment-tile"]')!;
            const buttons = [...tile.querySelectorAll<HTMLButtonElement>("button")];
            buttons.find(button => /retry|повтор/i.test(button.getAttribute("aria-label") ?? ""))!.click();
          });
          await page.waitForFunction(() => (window as unknown as { uploads: unknown[] }).uploads.length === 2);
          await page.evaluate(() => {
            const upload = (window as unknown as { uploads: { responseText: string; onload: () => void }[] }).uploads[1]!;
            upload.responseText = JSON.stringify({ upload: { id: "a".repeat(32), bytes: 100 * 1024 * 1024, sha256: "b".repeat(64) } });
            upload.onload();
          });
          await page.waitForSelector('[data-testid="attachment-tile"][data-status="ready"]');
          await page.screenshot({ path: path.join(out, `${name}-ready.png`) });
          await page.evaluate(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([new Uint8Array(100 * 1024 * 1024 + 1)], "oversized.ogg", { type: "audio/ogg" }));
            const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
            picker.files = transfer.files; picker.dispatchEvent(new Event("change", { bubbles: true }));
          });
          await page.waitForFunction(() => /oversized\.ogg[\s\S]*100 (?:MB|МБ)/.test(document.body.innerText));
          await page.screenshot({ path: path.join(out, `${name}-oversized.png`) });
          await page.click('button[type="submit"]');
          await page.waitForFunction(() => Boolean((window as unknown as { sent?: unknown }).sent));
          const sent = await page.evaluate(() => (window as unknown as { sent: { files: { base64: string; upload: { bytes: number } }[] } }).sent);
          expect(sent.files).toHaveLength(1);
          expect(sent.files[0]!.base64).toBe("");
          expect(sent.files[0]!.upload.bytes).toBe(100 * 1024 * 1024);
          readings[name] = { progressPercent: 37, progress, failureVisible: true, retryCompleted: true, oversizedRefused: true, sentBytes: sent.files[0]!.upload.bytes, pageErrors };
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
      fs.writeFileSync(path.join(evidence, "rendered.json"), JSON.stringify(readings, null, 2) + "\n");
    } finally {
      try { await browser?.close(); }
      finally { served.stop(); if (scratchFd !== undefined) fs.closeSync(scratchFd); }
    }
  }, 120_000);
});


describe("message document links", () => {
  browserTest("evidence HTML opens a sandboxed report only after a message link is activated", async () => {
    const { NextRequest } = await import("next/server");
    const { GET: artifact } = await import("@/app/api/artifact/route");
    const { GET: frame } = await import("@/app/api/artifact/frame/[...rest]/route");
    const { statePath } = await import("@/lib/configDir");
    const { proxy } = await import("@/proxy");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-report-"));
    const agents = statePath("evidence", "agents");
    fs.mkdirSync(agents, { recursive: true });
    const directory = fs.mkdtempSync(path.join(agents, "preview-"));
    const report = path.join(directory, "disk-usage.html");
    const localRaster = path.join(directory, "chart.png");
    fs.writeFileSync(localRaster, fixtureRasterPng());
    const out = path.resolve(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "evidence-html-preview");
    const heading = "Disk usage report";
    const reportSource = `<!doctype html><html lang="en"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="refresh" content="0;url=https://outside.invalid/refresh">
      <title>${heading}</title>
      <style>
        body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: #172332; background: #f4f7fa; }
        main { margin: 24px; padding: 20px; border: 1px solid #d6e0eb; border-radius: 12px; background: white; }
        h1 { margin: 0; font-size: 24px; }
        p { margin: 10px 0 18px; }
        progress { width: 100%; accent-color: #236ca0; }
      </style>
      <main><h1>${heading}</h1><p>Root volume · 24 GiB of 40 GiB used</p>
      <img alt="Local usage chart" style="width:160px;height:48px" src="chart.png"><img aria-hidden="true" alt="" style="display:none" src="/outside.png">
      <template shadowrootmode="open"><a href="https://outside.invalid/template">Template destination</a></template>
      <a href="https://outside.invalid/leave" target="_self" ping="https://outside.invalid/ping">Outside destination</a>
      <script>location.href = "https://outside.invalid/script"</script>
      <progress aria-label="Root volume used" max="40" value="24">60%</progress></main></html>`;
    fs.writeFileSync(report, reportSource);
    fs.mkdirSync(out, { recursive: true });
    let metadataReads = 0;
    let frameReads = 0;
    let lastFramePath = "";
    let offScopeServerRequests = 0;
    const observedFrameRequests: string[] = [];
    const conversationOffScopeRequests: string[] = [];
    const directTabOffScopeRequests: string[] = [];
    const chartResponses: Array<{ status: number; contentType: string | null; length: number | null }> = [];
    const framePolicies: string[] = [];
    const browserMessages: string[] = [];
    const offScopeNavigations: string[] = [];
    const throughProxy = async (request: Request, handler: (req: InstanceType<typeof NextRequest>) => Promise<Response>) => {
      const req = new NextRequest(request);
      const admission = proxy(req);
      return admission.headers.get("x-middleware-next") === "1" ? handler(req) : admission;
    };
    const responses: Record<string, (request: Request) => Promise<Response>> = {
      "/api/artifact": async request => {
        metadataReads++;
        const response = await throughProxy(request, artifact);
        if (response.ok) {
          const meta = await response.clone().json() as { frame?: string };
          if (meta.frame) lastFramePath = meta.frame;
          // The fixture server dispatches by exact pathname.
          if (meta.frame) responses[meta.frame] = async request => {
            frameReads++;
            const response = await throughProxy(request, frame);
            framePolicies.push(response.headers.get("content-security-policy") ?? "");
            return response;
          };
          if (meta.frame) {
            const prefix = meta.frame.slice(0, meta.frame.lastIndexOf("/") + 1);
            responses[`${prefix}chart.png`] = async request => {
              frameReads++;
              const response = await throughProxy(request, frame);
              chartResponses.push({ status: response.status, contentType: response.headers.get("content-type"), length: Number(response.headers.get("content-length")) || null });
              return response;
            };
          }
        }
        return response;
      },
      "/outside.png": async () => {
        offScopeServerRequests++;
        const png = fixtureRasterPng();
        const body = new Uint8Array(png.byteLength);
        body.set(png);
        return new Response(body.buffer, { headers: { "content-type": "image/png" } });
      },
    };
    const sockets = ownedBrowserSocketEnvironment();
    let served: Awaited<ReturnType<typeof serveEvidenceFixture>> | undefined;
    let alternateListener: ReturnType<typeof Bun.serve> | undefined;
    let browser: Browser | undefined;
    try {
      served = await serveEvidenceFixture(scratch, FIXTURE, responses);
      browser = await chromium.launch({ ...LAUNCH, env: sockets.env });
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of [390, 1280]) {
        const phone = width === 390;
        const reportLabel = lang === "uk" ? "Звіт про використання диска" : "Disk usage report";
        const query = new URLSearchParams({ case: "document-links", lang, cwd: scratch, parent: scratch, evidenceReport: report, reportLabel });
        const beforeOpen = metadataReads;
        const frameReadsBeforeOpen = frameReads;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?${query}`,
          { width, height: phone ? 844 : 900 }, theme, lang, "no-preference", phone);
        page.on("request", request => {
          const url = new URL(request.url());
          if (url.pathname.includes("/api/artifact/frame/")) observedFrameRequests.push(url.pathname);
          if (url.hostname === "outside.invalid") conversationOffScopeRequests.push(url.href);
        });
        page.on("console", message => { if (message.type() === "error") browserMessages.push(message.text()); });
        page.on("request", request => { if (request.url().startsWith("https://outside.invalid/")) offScopeNavigations.push(request.url()); });
        try {
          const link = page.getByRole("link", { name: reportLabel, exact: true });
          const pane = page.locator("[data-artifact-preview]");
          await link.waitFor();
          expect(await pane.count()).toBe(0);
          expect(await page.locator("iframe").count()).toBe(0);
          expect(metadataReads).toBe(beforeOpen);
          expect(frameReads).toBe(frameReadsBeforeOpen);
          if (phone) await link.tap();
          else await link.click();

          await pane.locator("iframe, [role=alert]").waitFor();
          expect(await pane.getAttribute("data-artifact-state")).toBe("ready");
          const reportFrame = pane.locator("iframe[data-preview-frame]");
          const title = reportFrame.contentFrame().getByRole("heading", { name: heading });
          await title.waitFor();
          expect(await reportFrame.contentFrame().getByText("Template destination", { exact: true }).count()).toBe(0);
          const localImage = reportFrame.contentFrame().getByRole("img", { name: "Local usage chart" });
          await localImage.waitFor();
          await localImage.evaluate(image => (image as HTMLImageElement).decode());
          const imageState = await localImage.evaluate(image => ({ complete: (image as HTMLImageElement).complete, width: (image as HTMLImageElement).naturalWidth, src: (image as HTMLImageElement).currentSrc }));
          expect(imageState).toMatchObject({ complete: true, width: 64 });
          expect(chartResponses.at(-1)).toMatchObject({ status: 200, contentType: "image/png" });
          const outsideLink = reportFrame.contentFrame().getByText("Outside destination", { exact: true });
          await outsideLink.click();
          expect(offScopeNavigations).toEqual([]);
          expect(await title.count()).toBe(1);
          expect(framePolicies.at(-1)).toContain("script-src 'none'");
          expect(framePolicies.at(-1)).toContain("/api/artifact/frame/");
          expect(offScopeServerRequests).toBe(0);
          expect(browserMessages.some(message => message.includes("Unrecognized Content-Security-Policy directive"))).toBe(false);
          expect(browserMessages.some(message => message.includes("chart.png") && message.includes("violates the following Content Security Policy"))).toBe(false);
          expect(await title.evaluate(() => {
            try { return { origin: window.origin, cookie: document.cookie }; }
            catch (error) { return { origin: window.origin, cookie: (error as DOMException).name }; }
          })).toEqual({ origin: "null", cookie: "SecurityError" });
          expect(await pane.getByText(translate(lang, "preview.why.denied")).count()).toBe(0);
          await pane.locator("[data-preview-about]").click();
          expect(await pane.locator("[data-preview-download]").count()).toBe(0);
          await pane.locator("[data-preview-about]").click();
          expect(await pane.locator('[data-preview-mode="source"]').count()).toBe(0);
          expect(metadataReads).toBe(beforeOpen + 1);
          expect(frameReads).toBe(frameReadsBeforeOpen + 2);
          expect(observedFrameRequests.some(request => request.endsWith("/chart.png"))).toBe(true);
          expect(conversationOffScopeRequests).toEqual([]);
          const directTab = await context.newPage();
          const directTabRequestStart = observedFrameRequests.length;
          directTab.on("request", request => {
            const url = new URL(request.url());
            if (url.pathname.includes("/api/artifact/frame/")) observedFrameRequests.push(url.pathname);
            if (url.hostname === "outside.invalid") directTabOffScopeRequests.push(url.href);
          });
          try {
            await directTab.goto(new URL(lastFramePath, served.base).toString());
            await directTab.getByRole("heading", { name: heading }).waitFor();
            const directChart = directTab.getByRole("img", { name: "Local usage chart" });
            await directChart.evaluate(image => (image as HTMLImageElement).decode());
            expect(observedFrameRequests.slice(directTabRequestStart).some(request => request.endsWith("/chart.png"))).toBe(true);
            expect(await directTab.evaluate(() => window.origin)).toBe("null");
            expect(await directTab.getByText("Template destination", { exact: true }).count()).toBe(0);
            await directTab.getByText("Outside destination", { exact: true }).click();
            expect(offScopeNavigations).toEqual([]);
            expect(directTabOffScopeRequests).toEqual([]);
            expect(await directTab.getByRole("heading", { name: heading }).count()).toBe(1);
          } finally { await directTab.close(); }
          expect(pageErrors).toEqual([]);
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}.png`) });
          await pane.getByRole("button", { name: translate(lang, "preview.close") }).click();
          await pane.waitFor({ state: "detached" });
        } finally { await context.close(); }
      }
      served.stop();
      fs.writeFileSync(report, reportSource.replace("</main>", `
        <picture><source media="(min-width: 1000px)" srcset="chart.png 1x, https://outside.invalid/picture.png 2x">
          <img alt="Picture usage chart" width="160" height="48" src="/outside.png"></picture>
        <img alt="Srcset usage chart" width="160" height="48" srcset="chart.png 1x, https://outside.invalid/srcset.png 2x">
        </main>`));
      served = await serveEvidenceFixture(scratch, FIXTURE, responses, { hostname: "::1" });
      const alternateListenerRequests: string[] = [];
      alternateListener = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(new URL(served.base).port),
        fetch(request) {
          alternateListenerRequests.push(new URL(request.url).pathname);
          return new Response("alternate loopback listener");
        },
      });
      const ipv6ChartCount = chartResponses.length;
      const ipv6Requests: string[] = [];
      const ipv6Responses: string[] = [];
      const ipv6Failures: string[] = [];
      const ipv6Messages: string[] = [];
      const ipv6OffScope: string[] = [];
      const recordIpv6OffScope = (request: { url(): string }) => {
        const url = new URL(request.url());
        if (url.hostname === "outside.invalid" || url.pathname === "/outside.png") ipv6OffScope.push(url.href);
      };
      const { context: ipv6Context, page: ipv6Page, pageErrors: ipv6Errors } = await openFixture(browser,
        `${served.base}?${new URLSearchParams({ case: "document-links", lang: "en", cwd: scratch, parent: scratch, evidenceReport: report, reportLabel: "Disk usage report" })}`,
        { width: 1280, height: 900 }, "light", "en");
      ipv6Page.on("request", request => {
        recordIpv6OffScope(request);
        const url = new URL(request.url());
        ipv6Requests.push(`${url.host} ${url.pathname.replace(/\/api\/artifact\/frame\/[^/]+/, "/api/artifact/frame/:scope")}`);
      });
      ipv6Page.on("response", response => {
        const url = new URL(response.url());
        if (url.pathname.includes("/api/artifact/frame/")) ipv6Responses.push(`${response.status()} ${response.headers()["content-type"] ?? ""} ${url.pathname.replace(/\/api\/artifact\/frame\/[^/]+/, "/api/artifact/frame/:scope")}`);
      });
      ipv6Page.on("requestfailed", request => ipv6Failures.push(`${request.failure()?.errorText ?? "unknown"} ${new URL(request.url()).pathname.replace(/\/api\/artifact\/frame\/[^/]+/, "/api/artifact/frame/:scope")}`));
      ipv6Page.on("console", message => { if (message.type() === "error") ipv6Messages.push(message.text()); });
      try {
        const link = ipv6Page.getByRole("link", { name: "Disk usage report", exact: true });
        await link.click();
        const frame = ipv6Page.locator("[data-preview-frame]");
        await frame.contentFrame().getByRole("heading", { name: heading }).waitFor();
        expect(framePolicies.at(-1)).toContain("base-uri 'none'");
        expect(framePolicies.at(-1)).not.toContain("localhost");
        const chart = frame.contentFrame().getByRole("img", { name: "Local usage chart" });
        await chart.waitFor();
        const chartState = await chart.evaluate(async image => {
          const element = image as HTMLImageElement;
          try { await element.decode(); } catch (error) { return { width: element.naturalWidth, src: element.currentSrc, error: (error as Error).message }; }
          return { width: element.naturalWidth, src: element.currentSrc, error: null };
        });
        expect({ chartState, chartCount: chartResponses.length - ipv6ChartCount, requests: ipv6Requests, responses: ipv6Responses, failures: ipv6Failures, csp: framePolicies.at(-1), messages: ipv6Messages })
          .toMatchObject({ chartState: { width: 64, error: null }, chartCount: 0 });
        expect(chartState.src).toMatch(/^data:image\/png;base64,/);
        expect(browserMessages.some(message => message.includes("chart.png") && message.includes("violates the following Content Security Policy"))).toBe(false);
        expect(framePolicies.at(-1)).toContain("img-src data:");
        expect(framePolicies.at(-1)).not.toContain("localhost");
        const responsiveNames = ["Picture usage chart", "Srcset usage chart"];
        for (const name of responsiveNames) {
          const image = frame.contentFrame().getByRole("img", { name });
          const raster = await image.evaluate(async node => {
            const image = node as HTMLImageElement;
            await image.decode();
            return { width: image.naturalWidth, source: image.currentSrc };
          });
          expect(raster.width).toBe(64);
          expect(raster.source).toMatch(/^data:image\/png;base64,/);
        }
        const direct = await ipv6Context.newPage();
        direct.on("request", recordIpv6OffScope);
        try {
          const response = await direct.goto(new URL(lastFramePath, served.base).href);
          expect(response?.status()).toBe(200);
          for (const name of responsiveNames) {
            const image = direct.getByRole("img", { name });
            const raster = await image.evaluate(async node => {
              const image = node as HTMLImageElement;
              await image.decode();
              return { width: image.naturalWidth, source: image.currentSrc };
            });
            expect(raster.width).toBe(64);
            expect(raster.source).toMatch(/^data:image\/png;base64,/);
          }
          expect(await direct.evaluate(() => window.origin)).toBe("null");
          await direct.screenshot({ path: path.join(out, "ipv6-direct.png") });
        } finally { await direct.close(); }
        await ipv6Page.screenshot({ path: path.join(out, "ipv6-preview.png") });
        expect(ipv6OffScope).toEqual([]);
        expect(offScopeServerRequests).toBe(0);
        expect(ipv6Requests.some(request => request.includes("localhost"))).toBe(false);
        expect(alternateListenerRequests).toEqual([]);
        expect(ipv6Errors).toEqual([]);
      } finally { await ipv6Context.close(); }
    } finally {
      await browser?.close();
      alternateListener?.stop(true);
      served?.stop();
      sockets.close();
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 90_000);

  browserTest("actual message clicks read exact source-worktree bytes through authenticated artifact routes", async () => {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("@/app/api/artifact/route");
    const { proxy } = await import("@/proxy");
    const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
    const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
    const { createHash } = await import("node:crypto");
    const out = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "document-links");
    fs.mkdirSync(out, { recursive: true });
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "document-links-"));
    const previousState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = path.join(fixture, "state");
    const parent = path.join(fixture, "repository");
    const source = path.join(fixture, "source-worktree");
    const sibling = path.join(fixture, "later-worktree");
    const report = path.join(source, "docs/report.md");
    const denied = path.join(fixture, "private/report.md");
    const changed = path.join(source, "docs/changed.md");
    const bytes = Array.from({ length: 110 }, (_, i) => i === 0 ? "# Source version" : i === 101 ? "EXACT UNCOMMITTED SOURCE OUTPUT" : `Source line ${i + 1}`).join("\n");
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };
    const commit = (directory: string, message: string) => git("-C", directory, "-c", "user.name=Fixture", "-c", "user.email=" + ["noreply", "example.invalid"].join("@"), "commit", "-qm", message, "--allow-empty");
    git("init", "-q", parent);
    commit(parent, "Initial fixture");
    git("-C", parent, "worktree", "add", "--detach", source, "HEAD");
    git("-C", parent, "worktree", "add", "--detach", sibling, "HEAD");
    for (const [directory, body] of [[parent, "PARENT COMMITTED VERSION"], [sibling, "LATER CURRENT VERSION"], [source, bytes], [path.dirname(denied), "PRIVATE OUTPUT"]]) {
      const file = directory === path.dirname(denied) ? denied : path.join(directory!, "docs/report.md");
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body!);
    }
    fs.writeFileSync(changed, "# Changed version\nOriginal bytes\n");
    git("-C", parent, "add", "docs/report.md");
    commit(parent, "Parent report version");
    // The declared report is absent from both commits in a real linked
    // checkout. A later HEAD cannot stand in for its uncommitted bytes.
    commit(source, "Later metadata");
    expect(git("-C", source, "ls-files", "docs/report.md")).toBe("");
    expect(git("-C", source, "status", "--porcelain", "--untracked-files=all")).toContain("?? docs/report.md");
    fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, "project-catalog.json"), JSON.stringify({ files: {
      source: { cwd: source, projectRoot: parent }, parent: { cwd: parent }, sibling: { cwd: sibling },
    } }));
    resetTeamStoreForTests();
    const store = teamStore();
    const now = Date.now();
    for (const [id, role] of [["fixture_owner", "owner"], ["fixture_outsider", "member"]] as const) store.insertMember({
      id, role, name: "Fixture", status: "active", color: "teal", telegram: null,
      createdAt: new Date(now).toISOString(), createdBy: "fixture", revokedAt: null,
    });
    const owner = mintSession(store, "fixture_owner", "claim", { surface: "desktop", browser: "chrome" }, now);
    const outsider = mintSession(store, "fixture_outsider", "claim", { surface: "desktop", browser: "chrome" }, now);
    const reads: { path: string | null; mode: string; status: number; hash?: string }[] = [];
    const adapter = async (request: Request) => {
      const req = new NextRequest(request);
      const admission = proxy(req);
      const response = admission.headers.get("x-middleware-next") === "1" ? await GET(req) : admission;
      const url = new URL(request.url);
      const read: typeof reads[number] = { path: url.searchParams.get("path"), mode: url.searchParams.get("mode") ?? "body", status: response.status };
      if (response.ok && read.mode === "body") read.hash = sha256(await response.clone().text());
      reads.push(read);
      if (read.path === changed && read.mode === "meta" && response.ok) fs.appendFileSync(changed, "New bytes\n");
      return response;
    };
    const served = await serveEvidenceFixture(path.join(fixture, "bundle"), FIXTURE, { "/api/artifact": adapter });
    const browser = await chromium.launch({ ...LAUNCH, ignoreDefaultArgs: ["--hide-scrollbars"] });
    const evidence: unknown[] = [];
    try {
      // The same adapter keeps the production perimeter and workspace checks:
      // no mock successful fetch can stand in for these negative controls.
      const resource = `${served.base}api/artifact?path=${encodeURIComponent(report)}`;
      for (const suffix of ["", "&mode=meta", "&download=1"]) for (const [value, status] of [[null, 401], [outsider.value, 403], [owner.value, 200]] as const) {
        const response = await fetch(resource + suffix, { headers: value ? { cookie: `${MEMBER_COOKIE}=${value}` } : {} });
        expect(response.status).toBe(status); await response.arrayBuffer();
      }
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of [390, 605, 820, 1000, 1050, 1280, 1440]) {
        const phone = width === 390;
        const query = new URLSearchParams({ case: "document-links", lang, cwd: source, parent, denied });
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?${query}`, { width, height: phone ? 844 : width === 1000 ? 700 : 900 }, theme, lang, "no-preference", phone);
        await context.addCookies([{ name: MEMBER_COOKIE, value: owner.value, url: served.base }]);
        try {
          const input = await page.evaluate(() => ({ coarse: matchMedia("(pointer: coarse)").matches, touchPoints: navigator.maxTouchPoints }));
          expect(input.coarse).toBe(phone);
          expect(input.touchPoints > 0).toBe(phone);
          const entry = page.getByRole("link", { name: "Source report", exact: true });
          await entry.waitFor();
          const initial = page.url();
          const start = reads.length;
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-message.png`) });
          if (phone) await entry.tap();
          else await entry.click();
          const pane = page.locator("[data-artifact-preview]");
          await pane.waitFor();
          const target = pane.locator("[data-preview-target]");
          await target.waitFor();
          expect(await target.innerText()).toContain("EXACT UNCOMMITTED SOURCE OUTPUT");
          /* The line is in the source, so that is what is shown, with the document one press away. */
          expect(await pane.locator('[data-preview-mode="rendered"]').count()).toBe(1);
          expect(reads.slice(start).some(read => read.path === report && read.mode === "meta" && read.status === 200)).toBe(true);
          expect(reads.slice(start).some(read => read.path === report && read.hash === sha256(bytes))).toBe(true);
          expect(page.url()).toBe(initial); expect(context.pages()).toHaveLength(1);
          const geometry = await pane.evaluate(element => {
            const box = element.getBoundingClientRect();
            const target = element.querySelector("[data-preview-target]")!;
            const range = document.createRange(); range.selectNodeContents(target);
            return { paneFits: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
              textFits: [...range.getClientRects()].every(r => r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight) };
          });
          expect(geometry).toEqual({ paneFits: true, textFits: true });
          for (let tab = 0; tab < 12; tab++) {
            await page.keyboard.press("Tab");
            expect(await pane.evaluate(element => element.contains(document.activeElement))).toBe(true);
          }
          const close = pane.getByRole("button", { name: translate(lang, "preview.close"), exact: true });
          if (phone) {
            const box = await close.boundingBox();
            expect(box!.width).toBeGreaterThanOrEqual(44);
            expect(box!.height).toBeGreaterThanOrEqual(44);
          }
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-source.png`) });
          const rawStart = reads.length;
          const rawPromise = context.waitForEvent("page");
          const about = pane.locator("[data-preview-about]");
          if (phone) await about.tap(); else await about.click();
          const openExternal = pane.locator("[data-preview-open-external]");
          if (phone) await openExternal.tap(); else await openExternal.click();
          const raw = await rawPromise;
          await raw.waitForLoadState();
          expect(raw.url()).toBe(resource);
          expect(await raw.locator("body").innerText()).toBe(bytes);
          expect(reads.slice(rawStart).some(read => read.path === report && read.status === 200 && read.hash === sha256(bytes))).toBe(true);
          expect(await raw.evaluate(() => window.opener === null)).toBe(true);
          await raw.close();
          if (phone) await close.tap(); else await close.click();
          await pane.waitFor({ state: "detached" });
          const heading = page.getByRole("link", { name: "Heading", exact: true });
          if (phone) await heading.tap(); else await heading.click();
          await pane.getByRole("heading", { name: "Source version", exact: true }).waitFor();
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-heading.png`) });
          if (phone) await close.tap(); else await close.click();
          const invisible = page.getByRole("link", { name: "Invisible", exact: true });
          if (phone) await invisible.tap(); else await invisible.click();
          await pane.locator("[data-preview-target]").waitFor();
          expect(await pane.innerText()).toContain("EXACT UNCOMMITTED SOURCE OUTPUT");
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-invisible.png`) });
          if (phone) await close.tap(); else await close.click();
          for (const [label, key] of [["Missing", "preview.why.missing"], ["Denied", "preview.why.denied"], ["Changed", "preview.why.changed"]] as const) {
            const link = page.getByRole("link", { name: label, exact: true });
            if (phone) await link.tap(); else await link.click();
            await pane.getByText(translate(lang, key), { exact: true }).waitFor();
            if (phone) await about.tap(); else await about.click();
            expect(await pane.locator("[data-preview-download], [data-preview-open-external]").count()).toBe(label === "Changed" ? 2 : 0);
            if (phone) await about.tap(); else await about.click();
            expect(page.url()).toBe(initial);
            expect(context.pages()).toHaveLength(1);
            const failureFits = await pane.getByRole("alert").evaluate(element => {
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) {
                if (!walker.currentNode.textContent?.trim()) continue;
                const range = document.createRange(); range.selectNodeContents(walker.currentNode);
                let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
                for (let parent = walker.currentNode.parentElement; parent; parent = parent.parentElement) {
                  const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
                  if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left, box.left + parent.clientLeft); right = Math.min(right, box.left + parent.clientLeft + parent.clientWidth); }
                  if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top, box.top + parent.clientTop); bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight); }
                }
                if ([...range.getClientRects()].some(rect => rect.left < left || rect.right > right || rect.top < top || rect.bottom > bottom)) return false;
              }
              return true;
            });
            expect(failureFits).toBe(true);
            if (phone) {
              expect(await close.evaluate(element => {
                const rect = element.getBoundingClientRect();
                return rect.width >= 44 && rect.height >= 44 && [
                  [rect.left + 1, rect.top + rect.height / 2], [rect.right - 1, rect.top + rect.height / 2],
                  [rect.left + rect.width / 2, rect.top + 1], [rect.left + rect.width / 2, rect.bottom - 1],
                ]
                  .every(([x, y]) => element.contains(document.elementFromPoint(x!, y!)));
              })).toBe(true);
            }
            await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-${label.toLowerCase()}.png`) });
            if (phone) await close.tap(); else await close.click();
          }
          const fragment = "#a=" + encodeURIComponent(report);
          await page.evaluate(hash => { location.hash = hash; }, fragment);
          await pane.getByRole("heading", { name: "Source version", exact: true }).waitFor();
          await page.goBack(); await pane.waitFor({ state: "detached" });
          await context.route("https://example.com/**", route => route.fulfill({ body: "External fixture" }));
          const popupPromise = context.waitForEvent("page");
          const external = page.getByRole("link", { name: "External", exact: true });
          if (phone) await external.tap(); else await external.click();
          const popup = await popupPromise;
          await popup.waitForLoadState();
          expect(popup.url()).toBe("https://example.com/guide");
          expect(await popup.evaluate(() => window.opener === null)).toBe(true);
          await popup.close();
          expect(pageErrors).toEqual([]);
          evidence.push({ lang, theme, width, input, sourceHash: sha256(bytes), geometry, reads: reads.slice(start).map(read => ({ ...read, path: read.path === report ? "source/docs/report.md" : read.path?.startsWith(source) ? "source/docs/" + path.basename(read.path) : "private/report.md" })) });
        } finally { await context.close(); }
      }
      // A vanished source checkout must not select either duplicate.
      fs.renameSync(source, path.join(fixture, "retained-source-worktree"));
      const missingSource = await fetch(resource, { headers: { cookie: `${MEMBER_COOKIE}=${owner.value}` } });
      expect(missingSource.status).toBe(404); await missingSource.arrayBuffer();
      expect(fs.readFileSync(path.join(parent, "docs/report.md"), "utf8")).toBe("PARENT COMMITTED VERSION");
      expect(fs.readFileSync(path.join(sibling, "docs/report.md"), "utf8")).toBe("LATER CURRENT VERSION");
      store.revokeSessionsOf("fixture_owner", new Date(now + 1).toISOString());
      const revoked = await fetch(resource, { headers: { cookie: `${MEMBER_COOKIE}=${owner.value}` } });
      expect(revoked.status).toBe(401); await revoked.arrayBuffer();
      fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify(evidence, null, 2));
    } finally {
      await browser.close(); served.stop(); resetTeamStoreForTests();
      if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }, 240_000);
});


describe("dictation recovery status", () => {
  /* P0, 2026-12-19: a dropped connection erased the dictated words and kept no audio while the
     notice claimed the text was in the draft. Each outcome now says exactly what is kept; a
     recording whose transcription failed is offered again from this browser's storage, as a
     reload finds it, and the retry replaces the kept words with the transcription. */
  browserTest("lost words keep the shown text and the audio, retry replaces them, and every outcome says what is kept", async () => {
    const out = path.resolve(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "dictation-status");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const sockets = ownedBrowserSocketEnvironment();
    let browser: Browser | null = null;
    const draft = "Confirmed opening words remain in the draft.";
    const shown = { en: "and these words were on screen when the connection dropped", uk: "а ці слова були на екрані, коли зʼєднання обірвалось" };
    const recovered = { en: "and these words came back from the saved audio.", uk: "а ці слова повернулись зі збереженого аудіо." };
    try {
      browser = await chromium.launch({ ...LAUNCH, env: sockets.env });
      const issues = ["batch", "silent", "read", "stored", "retried", "unsaved", "buffer", "reconnecting", "recognizing", "offline"] as const;
      const lost = (lang: "en" | "uk", saved: boolean) => [translate(lang, "dictation.notRecognized", { seconds: 14 }), translate(lang, "dictation.shownKept"),
        translate(lang, saved ? "dictation.audioSaved" : "dictation.audioNotSaved")].join(" ");
      const text = (lang: "en" | "uk", issue: typeof issues[number]) => issue === "stored" || issue === "retried" ? lost(lang, true)
        : issue === "batch" ? [translate(lang, "dictation.retryFailed", { status: 500 }), translate(lang, "dictation.audioSaved")].join(" ")
        : issue === "read" ? translate(lang, "dictation.readFailed")
        : issue === "silent" ? [translate(lang, "dictation.batch.noSpeech"), translate(lang, "dictation.audioSaved")].join(" ")
        : issue === "unsaved" ? lost(lang, false) : issue === "buffer" ? translate(lang, "dictation.bufferLimit")
          : issue === "recognizing" ? translate(lang, "mic.recognizing")
          : issue === "offline" ? translate(lang, "mic.offline") : translate(lang, "mic.reconnecting");
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const issue of issues) for (const width of issue === "batch" || issue === "silent" || issue === "read" ? [390, 1440] : [320, 390, 800, 1280]) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=dictation-status&lang=${lang}&issue=${issue}`, { width, height: 844 }, theme, lang);
        try {
          const retry = page.getByRole("button", { name: translate(lang, "dictation.retry"), exact: true });
          if (issue === "batch" || issue === "silent" || issue === "read") await retry.click();
          const message = page.getByText(text(lang, issue), { exact: true });
          await message.waitFor();
          const field = page.locator("textarea");
          if (issue === "recognizing" || issue === "reconnecting" || issue === "offline") {
            // Recording continues: the stop control and its running timer stay beside the notice, inside the row.
            const chip = page.locator(`[data-mic-${issue}]`);
            expect(await chip.getAttribute("aria-label")).toBe(translate(lang, "mic.stopRecognize"));
            expect(await chip.innerText()).toContain("1:13");
            if (issue === "offline") expect(await chip.getAttribute("title")).toBe(translate(lang, "dictation.offline"));
            const row = await chip.boundingBox(); expect(row).not.toBeNull();
            expect(row!.x).toBeGreaterThanOrEqual(0); expect(row!.x + row!.width).toBeLessThanOrEqual(width);
          }
          // A notice that says the shown words stay in the field is true: they are there.
          if (issue === "unsaved") expect(await field.inputValue()).toBe(`${draft} ${shown[lang]}`);
          if (issue === "stored" || issue === "retried" || issue === "batch" || issue === "silent" || issue === "read") {
            // The words that were on screen are in the field, and the retry sits beside the notice.
            expect(await field.inputValue()).toBe(`${draft} ${shown[lang]}`);
            const box = await retry.boundingBox(); expect(box).not.toBeNull();
            expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width);
            expect(box!.y + box!.height).toBeLessThanOrEqual(844);
            expect(box!.height).toBeGreaterThanOrEqual(width < 640 ? 44 : 32);
          } else {
            expect(await retry.count()).toBe(0);
            if (issue !== "unsaved") expect(await field.inputValue()).toBe(draft);
          }
          const bounds = await message.boundingBox(); expect(bounds).not.toBeNull();
          expect(bounds!.y).toBeGreaterThanOrEqual(0); expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844);
          // Its words, line by line, inside every box around them. The spinner beside them turns, and its corners are not read.
          expect(await message.evaluate(element => {
            const words = document.createRange();
            const text = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
              .flatMap(node => { words.selectNodeContents(node); return [...words.getClientRects()]; });
            for (let box: Element | null = element; box && box !== document.body; box = box.parentElement) {
              if (getComputedStyle(box).display === "inline") continue;
              const edge = box.getBoundingClientRect();
              if (text.some(line => line.top < edge.top - 1 || line.bottom > edge.bottom + 1 || line.left < edge.left - 1 || line.right > edge.right + 1)) return false;
            }
            return text.length > 0;
          })).toBe(true);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          if (issue === "retried") {
            await retry.click();
            await page.waitForFunction(() => !document.querySelector("[data-testid='dictation-stored']"));
            // The transcription replaces the kept words in place; nothing is doubled and the notice is gone.
            expect(await field.inputValue()).toBe(`${draft} ${recovered[lang]}`);
          }
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-${issue}.png`), fullPage: true });
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser?.close(); sockets.close(); served.stop(); }
  });
});

describe("finished agent", () => {
  /*
   * A finished agent reads as an outcome, not a fault (operator, 2026-12-01).
   * The recovery banner and its buttons are gone; on the desktop the header's
   * age carries the state, «done · 16 min ago», or «stopped · …» for a host
   * lost over an open turn, in the age's own quiet tone. The phone has no
   * pane header: its bar's state line says it once, in the same quiet tone,
   * and the composer under it is the ordinary one, with the ordinary send and
   * placeholder and no restart. Both surfaces — the conversation pane and the
   * seat's conversation — every language, theme and width, with one width
   * between the named pair.
   */
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  browserTest("the pane says done quietly, keeps the composer, and shows no recovery banner", async () => {
    const out = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "finished-agent");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const readings: Record<string, unknown> = {};
    try {
      for (const surface of ["pane", "orchestrator"] as const) for (const turn of ["settled", "open"] as const) for (const lang of ["en", "uk"] as const)
        for (const theme of ["light", "dark"] as const) for (const width of [390, 900, 1440]) {
          const tag = `${surface}-${turn}-${lang}-${theme}-${width}`;
          const phone = width === 390;
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=finished-agent&lang=${lang}&turn=${turn}&surface=${surface}`,
            { width, height: phone ? 844 : 900 }, theme, lang, "reduce", phone, 1, NOW);
          try {
            const textarea = page.locator("textarea").first();
            await textarea.waitFor();
            expect(await textarea.isEditable()).toBe(true);
            expect(await page.locator("[data-dead-host-banner]").count()).toBe(0);
            /* Nothing on the screen wears the danger tone or raises an alert. */
            const alarming = await page.evaluate(() => [...document.querySelectorAll(".text-danger, .bg-danger, .bg-danger-soft, .border-danger, [role=alert]")]
              .filter((node) => (node as HTMLElement).offsetParent !== null).map((node) => (node as HTMLElement).outerHTML.slice(0, 120)));
            expect(alarming).toEqual([]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            const ended = page.locator("[data-host-ended]");
            const age = translate(lang, "time.agoMin", { n: 16 });
            const statePhrase = turn === "settled" ? translate(lang, "mobile2.chat.stateDone", { age }) : translate(lang, "mobile2.chat.stateKilledAge", { age });
            /* No restart anywhere, in either language: a message brings the agent back. */
            const visible = await page.evaluate(() => document.body.innerText);
            const labels = await page.evaluate(() => [...document.querySelectorAll("[aria-label], [title], [placeholder]")]
              .map((node) => [node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("placeholder")].filter(Boolean).join(" ")).join("\n"));
            for (const text of [visible, labels]) expect(text).not.toMatch(/respawn|restart|перезапуст|відновити розмову|хост зупинено|host stopped/i);
            if (phone) {
              expect(await ended.count()).toBe(0);
              /* The bar says the state once, in the quiet tone the done state wears. */
              const bar = page.locator("[data-mobile2-chat-state]");
              expect(await bar.count()).toBe(1);
              expect(await bar.innerText()).toBe(statePhrase);
              expect(await bar.evaluate((node) => node.className.includes("text-secondary"))).toBe(true);
              expect(visible.split(statePhrase).length - 1).toBe(1);
              /* The composer is the ordinary one: Send in the slot, its own placeholder. */
              expect(await page.locator("[data-mobile2-send]").getAttribute("data-mobile2-send")).toBe("send");
              expect(await textarea.getAttribute("placeholder")).toBe(surface === "orchestrator"
                ? translate(lang, "composer.placeholderOrchestrator", { project: "delegatus" })
                : translate(lang, "composer.placeholderSend"));
            } else {
              if (surface === "orchestrator") {
                /* The seat's dock has no pane header and no state line: transcript and composer. */
                expect(await ended.count()).toBe(0);
                expect(await textarea.getAttribute("placeholder")).toBe(translate(lang, "composer.placeholderOrchestrator", { project: "delegatus" }));
                await page.screenshot({ path: path.join(out, `${tag}.png`) });
                expect(pageErrors).toEqual([]);
                continue;
              }
              expect(await ended.getAttribute("data-host-ended")).toBe(turn === "settled" ? "done" : "killed");
              expect(await ended.innerText()).toBe(statePhrase);
              expect(await ended.locator("button").count()).toBe(0);
              /* Measured from the text range: whole, inside the window and its header, and readable. */
              const reading = await ended.evaluate((node) => {
                const range = document.createRange();
                range.selectNodeContents(node);
                const text = range.getBoundingClientRect();
                const header = node.closest("header")!.getBoundingClientRect();
                const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
                const luminance = ([r, g, b]: number[]) => {
                  const channel = (c: number) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
                  return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
                };
                let surface: Element | null = node;
                let background = "rgba(0, 0, 0, 0)";
                while (surface) {
                  const fill = getComputedStyle(surface).backgroundColor;
                  if (parse(fill)[3] !== 0 && fill !== "rgba(0, 0, 0, 0)" && fill !== "transparent") { background = fill; break; }
                  surface = surface.parentElement;
                }
                const fg = luminance(parse(getComputedStyle(node).color));
                const bg = luminance(parse(background));
                return {
                  text: { left: text.left, right: text.right, top: text.top, bottom: text.bottom },
                  header: { left: header.left, right: header.right, top: header.top, bottom: header.bottom },
                  clipped: (node as HTMLElement).scrollWidth > (node as HTMLElement).clientWidth + 0.5,
                  color: getComputedStyle(node).color, background,
                  contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
                  fontSize: getComputedStyle(node).fontSize,
                  viewport: window.innerWidth,
                };
              });
              readings[tag] = reading;
              expect(reading.clipped).toBe(false);
              expect(reading.text.left).toBeGreaterThanOrEqual(reading.header.left);
              expect(reading.text.right).toBeLessThanOrEqual(Math.min(reading.header.right, reading.viewport));
              expect(reading.text.top).toBeGreaterThanOrEqual(reading.header.top);
              expect(reading.text.bottom).toBeLessThanOrEqual(reading.header.bottom);
              expect(reading.contrast).toBeGreaterThanOrEqual(4.5);
            }
            await page.screenshot({ path: path.join(out, `${tag}.png`) });
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
      fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify(readings, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  });
});

/*
 * Pictures attached on the phone (operator report, 2026-12-01: three
 * screenshots attached, and the composer showed only the draft, the model
 * chip, the paperclip, the mic and Send). The production window in a
 * viewport-tall column (`frame=bounded`), so the composer's box is measured and
 * capped as it is on a phone: a several-line draft with one and then three
 * staged pictures, and the message those three go out with. Frames and readings
 * go to `$LLV_EVIDENCE_DIR/composer-attachments/<LLV_EVIDENCE_PHASE>`.
 */
describe("attached pictures on the phone", () => {
  const VIEWPORTS = [
    { name: "phone-320x568", width: 320, height: 568, touch: true },
    { name: "phone-390x844", width: 390, height: 844, touch: true },
    /* The strip a phone keyboard leaves above itself. */
    { name: "phone-390x500", width: 390, height: 500, touch: true },
    { name: "between-600x900", width: 600, height: 900, touch: true },
    { name: "desktop-1280x900", width: 1280, height: 900, touch: false },
  ] as const;
  const DRAFT = {
    uk: "Подивись на ці три скріншоти з телефона.\nНа першому — композер без мініатюр.\nНа другому — надіслане повідомлення.\nНа третьому — як воно виглядає на комп'ютері.\nЩо з цим можна зробити?",
    en: "Look at these three screenshots from the phone.\nThe first is the composer without thumbnails.\nThe second is the sent message.\nThe third is how it looks on the computer.\nWhat can be done about it?",
  } as const;

  /** A phone-screenshot-shaped PNG (portrait, 9:19.5): a bar, rows of text-like strokes, one accent block. */
  function screenshotPng(hue: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
      return Buffer.concat([length, body, crc]);
    };
    const width = 360, height = 780;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
    const accent = [[214, 72, 64], [44, 132, 92], [52, 98, 196]][hue % 3]!;
    const rows = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const offset = y * (width * 3 + 1) + 1 + x * 3;
      const line = Math.floor((y - 90) / 26);
      const stroke = y >= 90 && y < 560 && (y - 90) % 26 < 12 && x >= 24 && x < 24 + 300 - ((line * 67) % 140);
      const block = y >= 600 && y < 720 && x >= 24 && x < 336;
      const [r, g, b] = y < 64 ? accent : block ? accent.map((c) => Math.round(c * 0.35 + 255 * 0.65)) : stroke ? [70, 74, 82] : [246, 247, 249];
      rows[offset] = r!; rows[offset + 1] = g!; rows[offset + 2] = b!;
    }
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
    ]);
  }
  const SHOTS = [0, 1, 2].map(screenshotPng);

  interface ComposerReading {
    /** Each waiting picture: its drawn box, how much of it is on screen, whether it keeps its proportions, whether its number lies on it, and whether a press on it reaches it. */
    pictures: { width: number; height: number; visibleWidth: number; visibleHeight: number; whole: boolean; numberOn: boolean; pressed: boolean }[];
    /** How many the line says it does not draw. */
    more: number;
    /** What a finger opens the pictures by, at its smallest. */
    target: number;
    fieldVisibleHeight: number;
    /** How much of the field an ancestor's edge cuts away, and how far its
        text window is from a whole number of lines: either cuts a line. */
    fieldCut: number;
    fieldLineRemainder: number;
    /** The part of a scrolled draft's line that shows above its first whole
        line, in the field's top padding: a cut line at the field's top edge. */
    fieldTopSliver: number;
    fieldScroll: { top: number; height: number; client: number; lineHeight: number; padTop: number; clipTop: number };
    sendHit: boolean;
    trayAboveField: boolean;
    overflowX: number;
    touch: boolean;
    /** Taken away one by one in the full-screen viewer. */
    removed?: number;
  }
  interface SentReading {
    images: { width: number; height: number; right: number; fills: number; whole: boolean; inside: boolean; number: string }[];
    /** The bound the operator's picture is drawn to: half the phone's screen up to 420 px, 360 px on the desktop. */
    bound: number;
    lightbox: boolean;
    overflowX: number;
  }

  const readComposer = (page: import("playwright-core").Page, mobile: boolean, touch: boolean) => page.evaluate(([phone, coarse]): ComposerReading => {
    /* What of an element is on screen: its box, cut by every ancestor that clips and by the window. */
    const visible = (element: Element) => {
      const own = element.getBoundingClientRect();
      let box = { left: own.left, top: own.top, right: own.right, bottom: own.bottom };
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const clip = parent.getBoundingClientRect();
        box = { left: Math.max(box.left, clip.left), top: Math.max(box.top, clip.top), right: Math.min(box.right, clip.right), bottom: Math.min(box.bottom, clip.bottom) };
      }
      box = { left: Math.max(box.left, 0), top: Math.max(box.top, 0), right: Math.min(box.right, innerWidth), bottom: Math.min(box.bottom, innerHeight) };
      return { width: Math.max(0, box.right - box.left), height: Math.max(0, box.bottom - box.top), box };
    };
    const hit = (element: Element | null) => {
      if (!element) return false;
      const { box, width, height } = visible(element);
      if (width < 1 || height < 1) return false;
      const target = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      return Boolean(target && (target === element || element.contains(target)));
    };
    const tray = document.querySelector<HTMLElement>('[data-testid="attachment-tray"]');
    const field = document.querySelector("textarea")!;
    const send = phone ? document.querySelector("[data-mobile2-send]") : document.querySelector('button[type="submit"]');
    const pictures = [...document.querySelectorAll<HTMLElement>('[data-testid="attachment-tile"]')].map((tile) => {
      const img = tile.querySelector("img")!, rect = img.getBoundingClientRect(), seen = visible(img), number = tile.querySelector(".fld-number")!.getBoundingClientRect();
      return { width: rect.width, height: rect.height, visibleWidth: seen.width, visibleHeight: seen.height,
        whole: Math.abs(rect.width / rect.height - img.naturalWidth / img.naturalHeight) < 0.03,
        numberOn: Math.min(rect.right, number.right) - Math.max(rect.left, number.left) > 0.5 && Math.min(rect.bottom, number.bottom) - Math.max(rect.top, number.top) > 0.5,
        pressed: hit(tile) };
    });
    const openers = [...document.querySelectorAll<HTMLElement>(".fld-tile, .fld-line-of-pictures")].map((opener) => opener.getBoundingClientRect());
    const fieldStyle = getComputedStyle(field);
    const lineHeight = parseFloat(fieldStyle.lineHeight);
    const textWindow = field.clientHeight - parseFloat(fieldStyle.paddingTop) - parseFloat(fieldStyle.paddingBottom);
    const lines = textWindow / lineHeight;
    const padTop = parseFloat(fieldStyle.paddingTop);
    const clipTop = Number(/^inset\(([\d.]+)px/.exec(fieldStyle.clipPath)?.[1] ?? 0);
    const straddle = field.scrollTop > padTop + 0.5 && lineHeight > 0 ? (field.scrollTop - padTop) % lineHeight : 0;
    const fieldTopSliver = straddle > 0.5 && lineHeight - straddle > 0.5 ? Math.max(0, lineHeight - straddle - clipTop) : 0;
    return {
      pictures,
      more: Number(document.querySelector(".fld-rest")?.textContent?.slice(1) ?? 0),
      target: openers.length ? Math.min(...openers.flatMap((rect) => [rect.width, rect.height])) : 0,
      fieldVisibleHeight: visible(field).height,
      fieldCut: Math.max(0, field.getBoundingClientRect().height - visible(field).height),
      /* Only a field that scrolls can cut a line inside it. */
      fieldLineRemainder: field.scrollHeight > field.clientHeight + 0.5 && lineHeight > 0 ? Math.abs(lines - Math.round(lines)) * lineHeight : 0,
      fieldTopSliver,
      fieldScroll: { top: field.scrollTop, height: field.scrollHeight, client: field.clientHeight, lineHeight, padTop, clipTop },
      sendHit: hit(send),
      trayAboveField: tray ? tray.getBoundingClientRect().bottom <= field.getBoundingClientRect().top + 0.5 : false,
      overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
      touch: coarse,
    };
  }, [mobile, touch] as const);
  browserTest("waiting pictures are whole and go one by one in the viewer; sent ones are readable and open full size", async () => {
    const out = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "composer-attachments", process.env.LLV_EVIDENCE_PHASE ?? "current");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const sockets = ownedBrowserSocketEnvironment();
    const browser = await chromium.launch({ ...LAUNCH, env: sockets.env });
    const readings: Record<string, ComposerReading | SentReading> = {};
    try {
      for (const engine of ["codex", "claude"] as const) for (const viewport of VIEWPORTS) for (const theme of ["light", "dark"] as const) for (const lang of ["uk", "en"] as const) {
        const mobile = viewport.width < 640 || viewport.height < 600;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=lifecycle&frame=bounded&lang=${lang}`,
          { width: viewport.width, height: viewport.height }, theme, lang, "no-preference", viewport.touch);
        /* The conversation's own copy of each picture, served as the inbox route would. */
        await context.route("**/api/inbox*", (route) => {
          const name = new URL(route.request().url()).searchParams.get("name") ?? "";
          const index = /-(\d)\.png$/.exec(name)?.[1];
          return route.fulfill({ status: 200, contentType: "image/png", body: SHOTS[index ? Number(index) - 1 : 0] });
        });
        const tag = `${engine}-${viewport.name}-${theme}-${lang}`;
        try {
          await page.waitForSelector("textarea");
          await page.evaluate(([scenario, image]) => {
            const host = (window as unknown as { llvHost: { reset(): void; scenario(id: string): void; inlineImage(base64: string): void } }).llvHost;
            host.reset();
            host.scenario(scenario);
            host.inlineImage(image);
          }, [engine === "claude" ? "claude-canonical" : "success", SHOTS[1]!.toString("base64")] as const);
          await page.fill("textarea", DRAFT[lang]);
          /* The same draft with nothing staged: the height the field keeps once pictures are. */
          await page.waitForTimeout(150);
          readings[`${tag}-composer-0`] = await readComposer(page, mobile, viewport.touch);
          const stage = async (files: number[]) => {
            await page.setInputFiles('input[type="file"]', files.map((index) => ({
              name: `screenshot-${index + 1}.png`, mimeType: "image/png", buffer: SHOTS[index % 3]!,
            })));
          };
          await stage([0]);
          await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length === 1);
          await page.waitForTimeout(150);
          readings[`${tag}-composer-1`] = await readComposer(page, mobile, viewport.touch);
          await page.screenshot({ path: path.join(out, `${tag}-composer-1.png`) });
          await stage([1, 2]);
          await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length === 3);
          await page.waitForTimeout(150);
          readings[`${tag}-composer-3`] = await readComposer(page, mobile, viewport.touch);
          await page.screenshot({ path: path.join(out, `${tag}-composer-3.png`) });
          /* Six stand whole at once, on any screen. Then the three extra are taken away in the viewer. */
          await stage([3, 4, 5]);
          await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length === 6);
          await page.waitForTimeout(150);
          readings[`${tag}-composer-6`] = await readComposer(page, mobile, viewport.touch);
          await page.screenshot({ path: path.join(out, `${tag}-composer-6.png`) });
          await page.locator('.fld-tile, .fld-line-of-pictures').first().click();
          await page.locator("[data-picture-viewer]").waitFor();
          for (let at = 1; at < 6; at += 1) await page.keyboard.press("ArrowRight");
          for (let left = 5; left >= 3; left -= 1) {
            await page.locator("[data-viewer-remove]").click();
            await page.waitForFunction((count) => document.querySelector("[data-lightbox-position]")?.textContent === `${count} / ${count}`, left);
          }
          await page.locator(".viewer-close").click();
          await page.locator("[data-picture-viewer]").waitFor({ state: "detached" });
          (readings[`${tag}-composer-6`] as ComposerReading).removed = 6 - await page.locator('[data-testid="attachment-tile"]').count();

          await page.click('button[type="submit"]');
          await page.evaluate(() => (window as unknown as { llvHost: { settle(status: string): void } }).llvHost.settle("delivered"));
          await page.evaluate(() => (window as unknown as { llvHost: { echo(): void } }).llvHost.echo());
          const pictures = '[data-log-feed-scroller] img[src^="/api/inbox"], [data-log-feed-scroller] img[src^="data:image"]';
          await page.waitForFunction((selector) => [...document.querySelectorAll<HTMLImageElement>(selector)].filter((img) => img.complete && img.naturalWidth > 0).length === 3, pictures, { timeout: 10_000 });
          await page.evaluate(() => { const feed = document.querySelector("[data-log-feed-scroller]"); if (feed) feed.scrollTop = feed.scrollHeight; });
          await page.waitForTimeout(200);
          const sent = await page.evaluate(([selector, phone]) => {
            return {
              images: [...document.querySelectorAll<HTMLImageElement>(selector)].map((img) => {
                const rect = img.getBoundingClientRect();
                const row = img.closest(".tl-picture-row")!;
                const block = img.closest("[data-user-bubble]")?.getBoundingClientRect();
                const tiles = [...row.querySelectorAll("img")].map((tile) => tile.getBoundingClientRect());
                const room = row.parentElement!.clientWidth - parseFloat(getComputedStyle(row.parentElement!).paddingRight);
                return {
                  width: rect.width, height: rect.height, right: rect.right,
                  /* The tallest it can stand beside its neighbours. */
                  fills: (room - 4 * (tiles.length - 1)) * rect.height / tiles.reduce((sum, tile) => sum + tile.width, 0),
                  whole: Math.abs(rect.width / rect.height - img.naturalWidth / img.naturalHeight) < 0.01,
                  inside: Boolean(block && rect.left >= block.left && rect.right <= block.right && rect.top >= block.top && rect.bottom <= block.bottom),
                  number: img.parentElement!.innerText.trim(),
                };
              }),
              bound: phone ? Math.min(innerHeight * 0.5, 420) : 360,
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          }, [pictures, mobile] as const);
          await page.screenshot({ path: path.join(out, `${tag}-sent-3-end.png`) });
          /* The message from its first line: the bubble at the top of the feed, its pictures under it. */
          /* Wheeled there, as a person would: the feed follows its newest row until it is scrolled away from it. */
          const feedBox = (await page.locator("[data-log-feed-scroller]").boundingBox())!;
          await page.mouse.move(feedBox.x + feedBox.width / 2, feedBox.y + feedBox.height / 2);
          for (let step = 0; step < 20; step += 1) {
            const offset = await page.evaluate(() => {
              const feed = document.querySelector("[data-log-feed-scroller]")!;
              const bubbles = document.querySelectorAll("[data-user-bubble]");
              const bubble = bubbles[bubbles.length - 1];
              return bubble ? bubble.getBoundingClientRect().top - feed.getBoundingClientRect().top - 8 : 0;
            });
            if (Math.abs(offset) < 2) break;
            await page.mouse.wheel(0, Math.max(-400, Math.min(400, offset)));
            await page.waitForTimeout(120);
          }
          await page.waitForTimeout(200);
          await page.screenshot({ path: path.join(out, `${tag}-sent-3.png`) });
          await page.locator(pictures).first().click();
          const lightbox = await page.locator('[role="dialog"][aria-modal="true"] img').first()
            .waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false);
          if (lightbox) await page.screenshot({ path: path.join(out, `${tag}-sent-open.png`) });
          readings[`${tag}-sent-3`] = { ...sent, lightbox };
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); served.stop(); sockets.close(); }
    fs.writeFileSync(path.join(out, "readings.json"), `${JSON.stringify(readings, null, 2)}\n`);

    /* Judged after every frame is written, so a failing revision still leaves its frames. */
    const failures: string[] = [];
    for (const [key, reading] of Object.entries(readings)) {
      if ("pictures" in reading) {
        const staged = key.endsWith("composer-6") ? 6 : key.endsWith("composer-3") ? 3 : key.endsWith("composer-0") ? 0 : 1;
        if (/phone-/.test(key) && reading.fieldCut > 0.5) failures.push(`${key}: ${reading.fieldCut}px of the field cut by its box`);
        if (/phone-/.test(key) && reading.fieldLineRemainder > 1) failures.push(`${key}: the field's window cuts a line by ${reading.fieldLineRemainder}px`);
        if (/phone-/.test(key) && reading.fieldTopSliver > 0.5) failures.push(`${key}: ${reading.fieldTopSliver}px of a cut line above the field's first whole line`);
        if (reading.pictures.length + reading.more !== staged) failures.push(`${key}: ${reading.pictures.length} pictures and ${reading.more} more`);
        if (reading.more) failures.push(`${key}: ${reading.more} pictures are not drawn`);
        reading.pictures.forEach((picture, index) => {
          if (!picture.whole) failures.push(`${key}: picture ${index + 1} is out of proportion at ${Math.round(picture.width)}x${Math.round(picture.height)}`);
          if (picture.visibleHeight < picture.height - 0.5 || picture.visibleWidth < picture.width - 0.5) failures.push(`${key}: picture ${index + 1} shows ${Math.round(picture.visibleWidth)}x${Math.round(picture.visibleHeight)} of ${Math.round(picture.width)}x${Math.round(picture.height)}`);
          if (picture.numberOn) failures.push(`${key}: the number lies on picture ${index + 1}`);
          if (!picture.pressed) failures.push(`${key}: picture ${index + 1} is covered`);
        });
        if (staged && reading.touch && reading.target < 43.5) failures.push(`${key}: a picture is opened by a ${Math.round(reading.target)}px target`);
        if (staged === 6 && reading.removed !== 3) failures.push(`${key}: ${reading.removed} pictures removed of 3`);
        if (reading.fieldVisibleHeight < 30) failures.push(`${key}: field ${reading.fieldVisibleHeight}px`);
        if (!reading.sendHit) failures.push(`${key}: Send not reachable`);
        if (reading.overflowX > 0) failures.push(`${key}: page overflows by ${reading.overflowX}px`);
      } else {
        if (reading.images.length !== 3) failures.push(`${key}: ${reading.images.length} sent pictures`);
        for (const [index, image] of reading.images.entries()) {
          /* Each screenshot is taller than the bound, so a readable picture
             reaches it, or its row fills the message's width. */
          if (image.height < Math.min(reading.bound, image.fills) - 1) failures.push(`${key}: picture ${index + 1} drawn ${Math.round(image.width)}x${Math.round(image.height)}, its row allows ${Math.round(Math.min(reading.bound, image.fills))} px`);
          if (!image.whole) failures.push(`${key}: picture ${index + 1} is cropped or stretched`);
          /* In the message it was sent with, counted under it. */
          if (!image.inside) failures.push(`${key}: picture ${index + 1} leaves its message`);
          if (image.number !== String(index + 1)) failures.push(`${key}: picture ${index + 1} is numbered «${image.number}»`);
        }
        if (!reading.lightbox) failures.push(`${key}: tapping a picture opens nothing`);
        if (reading.overflowX > 0) failures.push(`${key}: page overflows by ${reading.overflowX}px`);
      }
    }
    expect(failures).toEqual([]);
  }, 900_000);
});

describe("operator delivery across a restart", () => {
  browserTest("a restart preserves message order and exposes only proven retries after reload", async () => {
    const out = path.join(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "restart-delivery");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(path.join(process.env.TMPDIR!, "restart-browser"), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const width of [390, 1440]) for (const lang of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const) {
        for (const state of ["waiting", "orphan", "delivered", "lost", "later", "unclaimed"]) {
          if (state === "unclaimed" && (width !== 390 || lang !== "en" || theme !== "light")) continue;
          const { page, context, pageErrors } = await openFixture(browser,
            `${served.base}?case=restart-delivery&frame=bounded&state=${state}&lang=${lang}`,
            { width, height: width === 390 ? 844 : 900 }, theme, lang, "reduce", width === 390, 1,
            new Date(state === "waiting" ? "2026-12-25T08:20:00Z" : "2026-12-25T08:22:35Z"));
          try {
            const lost = state === "lost" || state === "later" || state === "unclaimed";
            const marker = page.locator(`[data-operator-delivery=${lost ? "lost" : state === "waiting" || state === "orphan" ? "accepted" : "confirmed"}]`).first();
            const retry = page.locator("[data-send-again]");
            for (const reload of [false, true]) {
              if (reload) await page.reload();
              await marker.waitFor({ state: "attached", timeout: 5000 });
              const line = marker.locator("[data-delivery-line]");
              if (state === "orphan") expect(await line.innerText()).toContain(translate(lang, "delivery.wait.awaiting-orchestrator"));
              if (state === "waiting") expect(await line.innerText()).toContain(lang === "uk" ? "Очікує перезапуску" : "Waiting for the agent");
              if (lost) {
                expect(await line.innerText()).toContain(lang === "uk" ? "Не доставлено" : "Not delivered");
                expect(await retry.innerText({ timeout: 3000 })).toBe(translate(lang, "outbox.action.retry"));
                expect(await page.locator("[data-lost-counter]").innerText({ timeout: 3000 }))
                  .toBe(translate(lang, "runtime.receipt.chip", { count: 1 }));
                const box = await retry.boundingBox();
                expect(box && box.x >= 0 && box.x + box.width <= width && box.y > 0 && box.y + box.height <= page.viewportSize()!.height).toBe(true);
              } else expect(await retry.count()).toBe(0);
              if (state === "later") {
                const messages = await page.locator("[data-user-bubble]").allTextContents();
                expect(messages).toHaveLength(2);
                expect(messages[1]).toContain(lang === "uk" ? "Де лежить" : "Where is");
              }
              expect(pageErrors).toEqual([]);
            }
            if (state !== "unclaimed") await page.screenshot({ path: path.join(out, `${state}-${lang}-${theme}-${width}.png`) });
            if (lost) {
              await retry.click({ timeout: 3000 });
              await page.locator('[data-retried="1"]').waitFor({ state: "attached", timeout: 3000 });
            }
          } finally { await context.close(); }
        }
      }
    } finally { await browser.close(); served.stop(); }
  }, 240_000);
});

describe("operator delivery evidence", () => {
  for (const engineName of ENGINES) browserTest(`each message shows its own evidence across reload and an explicit late check in ${engineName}`, async () => {
    const out = path.join(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", engineName === "webkit" ? "operator-delivery-webkit" : "operator-delivery");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(path.join(process.env.TMPDIR!, "delivery-browser"), FIXTURE);
    const sockets = ownedBrowserSocketEnvironment();
    const browser = await launchEngine(engineName, { ...LAUNCH, env: sockets.env });
    const measurements = [];
    try {
      for (const width of [390, 768, 1280]) for (const theme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) {
        const { page, context, pageErrors } = await openFixture(browser, `${served.base}?case=operator-delivery&lang=${lang}`,
          { width, height: 844 }, theme, lang, "reduce", width === 390);
        try {
          const labels = lang === "en" ? ["Accepted", "Delivered", "Delivery unconfirmed", "Not delivered"]
            : ["Прийнято", "Доставлено", "Доставку не підтверджено", "Не доставлено"];
          const ready = async () => {
            await page.locator("[data-operator-delivery=lost]").waitFor({ timeout: 5000 });
            expect(await page.locator("[data-operator-delivery] [data-outbox-status]").allTextContents()).toEqual(labels);
          };
          await ready();
          await page.reload();
          await ready();
          const reading = await page.evaluate(() => {
            /* The indicators: a delivered message has none. */
            const rows = [...document.querySelectorAll<HTMLElement>("[data-operator-delivery]")].filter((row) => row.querySelector(":scope > button"));
            function luminance(color: string) {
              const ctx = document.createElement("canvas").getContext("2d")!;
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, 1, 1);
              return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).reduce((sum, channel, index) => {
                const c = channel / 255;
                return sum + [0.2126, 0.7152, 0.0722][index]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
              }, 0);
            }
            const bg = luminance(getComputedStyle(document.querySelector("main")!).backgroundColor);
            return rows.map((row, i) => {
              const box = row.getBoundingClientRect();
              const fg = luminance(getComputedStyle(row).color);
              const target = row.querySelector("button")?.getBoundingClientRect();
              return { top: box.top, bottom: box.bottom, clipped: box.left < 0 || box.right > innerWidth || row.scrollWidth > row.clientWidth,
                overlap: i > 0 && rows[i - 1]!.getBoundingClientRect().bottom > box.top,
                contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05), target: target && Math.min(target.width, target.height) };
            });
          });
          measurements.push({ width, theme, lang, reading });
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}.png`) });
          expect(await senderFaults(page)).toEqual({ faults: [], messages: 5, unnamed: 0 });
          expect(reading.every(row => row.top >= 0 && row.bottom <= 844 && !row.clipped && !row.overlap && row.contrast >= 4.5)).toBe(true);
          expect(reading).toHaveLength(3);
          for (const row of reading) expect(row.target).toBeGreaterThanOrEqual(width === 390 ? 44 : 24);
          /* Waiting, unconfirmed and failed carry the indicator; the delivered
             message is drawn like every delivered row, its copy beside it. */
          const triggers = page.locator("[data-user-bubble] [data-operator-delivery] > button");
          expect(await triggers.count()).toBe(3);
          const deliveredLook = () => page.evaluate(() => [...document.querySelectorAll("[data-operator-delivery=confirmed]")].map((marker) => {
            const row = marker.closest("[data-message-row-root]")!;
            return { indicator: Boolean(row.querySelector("[data-operator-delivery] > button")),
              copy: Boolean(row.querySelector("[data-copy]")) };
          }));
          expect(await deliveredLook()).toEqual([{ indicator: false, copy: true }]);
          expect(await page.locator("[data-message-menu]:visible").count()).toBe(0);
          /* The proven failure offers its one retry in its menu (the sheet on a phone). */
          await page.locator("[data-operator-delivery=lost] > button").click();
          expect(await page.locator("[data-message-menu]:visible [data-outbox-operation-retry]").count()).toBe(1);
          await page.keyboard.press("Escape");
          await page.locator("[data-message-menu]:visible").waitFor({ state: "hidden", timeout: 3000 });
          expect(await page.locator("[data-message-menu]:visible").count()).toBe(0);
          const openPanel = page.locator("[data-message-menu]:visible");
          await page.locator("[data-operator-delivery=accepted] > button").click();
          await page.locator("[data-outbox-interrupt=item-0]").waitFor({ timeout: 3000 });
          await page.waitForTimeout(100);
          /* The desktop menu stands at its indicator, over the feed and clear of the message's own controls. */
          const menuReading = await page.evaluate(() => {
            const overlay = document.querySelector<HTMLElement>("[data-message-menu][popover]:popover-open");
            if (!overlay) return null;
            const cover = overlay.getBoundingClientRect();
            const at = overlay.parentElement!.querySelector(":scope > button")!.getBoundingClientRect();
            const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
            const covered = [...overlay.closest(".tl-own-main")!.querySelectorAll("button")].filter((button) => !overlay.contains(button) && overlap(button.getBoundingClientRect(), cover)).map((button) => button.getAttribute("aria-label") ?? "button");
            const dx = Math.max(0, at.left - cover.right, cover.left - at.right);
            const dy = Math.max(0, at.top - cover.bottom, cover.top - at.bottom);
            return { menu: [cover.left, cover.top, cover.right, cover.bottom].map(Math.round), indicator: [at.left, at.top, at.right, at.bottom].map(Math.round),
              distance: Math.round(Math.hypot(dx, dy) * 10) / 10, covered,
              inView: cover.left >= 0 && cover.top >= 0 && cover.right <= innerWidth && cover.bottom <= innerHeight };
          });
          measurements.push({ width, theme, lang, menu: menuReading });
          await page.screenshot({ path: path.join(out, `${lang}-${theme}-${width}-menu.png`) });
          if (width > 390) {
            expect(menuReading).not.toBeNull();
            expect({ width, theme, lang, covered: menuReading!.covered, inView: menuReading!.inView }).toEqual({ width, theme, lang, covered: [], inView: true });
            expect(menuReading!.distance).toBeLessThanOrEqual(8);
          }
          await page.locator("[data-outbox-interrupt=item-0]").click();
          await page.locator("[data-interrupted=item-0]").waitFor({ state: "attached", timeout: 5000 });
          await page.locator("[data-outbox-interrupt]").waitFor({ state: "detached", timeout: 5000 });
          expect(await openPanel.count()).toBe(0);
          /* Released and confirmed, it reads like the other delivered message. */
          await page.locator("[data-operator-delivery=accepted]").waitFor({ state: "detached", timeout: 5000 });
          expect(await deliveredLook()).toEqual([{ indicator: false, copy: true }, { indicator: false, copy: true }]);
          await page.locator("[data-operator-delivery=unknown] > button").click();
          await page.locator("[data-outbox-check]").click();
          await page.locator("[data-delivery-evidence]").filter({ hasText: "Codex" }).waitFor({ state: "attached", timeout: 5000 });
          const redirect = page.getByText(lang === "uk" ? "Передано новому оркестратору" : "Passed to the new orchestrator");
          expect(await redirect.isVisible()).toBe(true);
          expect(await page.locator('[data-send-again="item-2"]').count()).toBe(0);
          expect(await deliveredLook()).toEqual(Array(3).fill({ indicator: false, copy: true }));
          expect(await page.locator("[data-method=GET]").count()).toBe(1);
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally {
      fs.writeFileSync(path.join(out, "measurements.json"), JSON.stringify(measurements));
      await browser.close(); sockets.close(); served.stop();
    }
  }, 180_000);
});

describe("an acknowledged unconfirmed delivery leaves the composer chip", () => {
  /*
   * The `unconfirmed-acknowledged` fixture: the production composer bar and
   * receipt list over two sends whose fate nobody confirmed, behind the
   * «Unconfirmed: 2» chip in the pane's own slot. First a Discard whose repeats
   * were refused: the row says so in its own sentence and keeps Discard. Then
   * the settlement record's acknowledgement for one operation, then for the
   * other: the chip counts one, then is gone. Readings go to
   * `evidence/unconfirmed-acknowledged/frames.json`; frames to
   * `$LLV_EVIDENCE_DIR/unconfirmed-acknowledged/` (or `.artifacts/`), which is
   * not committed.
   */
  const VIEWPORTS = [
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
    { name: "phone-390", width: 390, height: 844, touch: true },
  ] as const;

  browserTest("before, with a refused Discard, and after each acknowledgement, en and uk, light and dark", async () => {
    const out = path.resolve(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "unconfirmed-acknowledged");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const readings: Record<string, unknown> = {};
    try {
      for (const viewport of VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=unconfirmed-acknowledged&lang=${lang}`,
          { width: viewport.width, height: viewport.height }, scheme, lang, "reduce", viewport.touch);
        const key = `${viewport.name}-${lang}-${scheme}`;
        try {
          await page.locator("[data-receipts-chip]").waitFor();
          await page.evaluate(() => document.fonts.ready);
          const read = () => page.evaluate(() => {
            const chip = document.querySelector<HTMLElement>("[data-receipts-chip]");
            const failed = document.querySelector<HTMLElement>("[data-receipt-discard-failed]");
            const card = failed?.closest("[data-delivery-check-card]") ?? null;
            const discard = card?.querySelector<HTMLButtonElement>("[data-receipt-discard]") ?? null;
            const inView = (element: Element | null) => {
              if (!element) return null;
              const box = element.getBoundingClientRect();
              return box.width > 0 && box.height > 0 && box.left >= -0.5 && box.right <= innerWidth + 0.5
                && box.top >= -0.5 && box.bottom <= innerHeight + 0.5;
            };
            return {
              chip: chip ? chip.textContent?.trim() ?? "" : null,
              chipLabel: chip?.getAttribute("aria-label") ?? null,
              cards: document.querySelectorAll("[data-delivery-check-card]").length,
              failedText: failed?.textContent?.trim() ?? null,
              failedRole: failed?.getAttribute("role") ?? null,
              failedColor: failed ? getComputedStyle(failed).color : null,
              failedInView: inView(failed),
              discardEnabled: discard ? !discard.disabled : null,
              discardInView: inView(discard),
              overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
            };
          });
          const before = await read();
          await page.screenshot({ path: path.join(out, `${key}-1-before.png`) });
          await page.locator("[data-receipts-chip]").click();
          await page.evaluate(() => (document.querySelector("[data-fail-discard]") as HTMLButtonElement).click());
          await page.locator("[data-receipt-discard-failed]").waitFor();
          const failed = await read();
          await page.screenshot({ path: path.join(out, `${key}-2-discard-failed.png`) });
          await page.evaluate(() => (document.querySelector("[data-acknowledge]") as HTMLButtonElement).click());
          await page.waitForSelector("[data-evidence-case][data-acknowledged='1']");
          const one = await read();
          await page.screenshot({ path: path.join(out, `${key}-3-one-acknowledged.png`) });
          await page.evaluate(() => (document.querySelector("[data-acknowledge]") as HTMLButtonElement).click());
          await page.waitForSelector("[data-evidence-case][data-acknowledged='2']");
          await page.waitForFunction(() => !document.querySelector("[data-runtime-receipt-stack]"));
          const after = await read();
          await page.screenshot({ path: path.join(out, `${key}-4-after.png`) });
          readings[key] = { before, failed, one, after };

          expect(pageErrors).toEqual([]);
          expect(before.chip).toContain(translate(lang, "runtime.receipt.chipUnconfirmed", { count: 2 }));
          expect(before.overflowX).toBe(0);
          expect(failed.failedText).toBe(translate(lang, "composer.deliveryDiscardFailed"));
          expect(failed.failedRole).toBe("alert");
          expect(failed.discardEnabled).toBe(true);
          expect(failed.failedInView).toBe(true);
          expect(failed.discardInView).toBe(true);
          expect(failed.overflowX).toBe(0);
          /* The first acknowledgement takes the row with the refused Discard. */
          expect(one.failedText).toBeNull();
          expect(one.cards).toBe(1);
          expect(after.chip).toBeNull();
          expect(after.cards).toBe(0);
          expect(after.overflowX).toBe(0);
        } finally { await context.close(); }
      }
      const file = "evidence/unconfirmed-acknowledged/frames.json";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(readings, null, 2) + "\n");
    } finally { await browser.close(); served.stop(); }
  }, 300_000);
});

describe("unconfirmed and waiting messages: the indicator in the bubble, its menu and the counter", () => {
  /*
   * The `unconfirmed-delivery` fixture (variant 1, chosen 2026-12-19): history
   * rows, one message waiting for the current turn, the unconfirmed messages
   * painted by `UnconfirmedMessageRows`, and the production composer bar with
   * the counter beside the own-message navigator. Nine states at a 390 px
   * phone with touch, a 768 px tablet and desktops of 1280 and 1440 px, uk and
   * en, light and dark: one waiting, one unconfirmed, three with the counter, the newest
   * message's menu (the sheet on a phone), the counter pressed, after the
   * interrupt, after the retry's check, after a discard, and one message longer than its
   * receipt's summary. Every message still on its way shows all its words and
   * says its state in words beside its time. Frames and
   * `readings.json` go to `$LLV_EVIDENCE_DIR/unconfirmed-delivery`, never
   * into the tree.
   */
  const DEVICES = [
    { name: "phone-390", width: 390, height: 844, touch: true },
    { name: "tablet-768", width: 768, height: 900, touch: false },
    { name: "desktop-1280", width: 1280, height: 800, touch: false },
    { name: "desktop-1440", width: 1440, height: 900, touch: false },
  ] as const;
  const STATES = ["waiting", "one", "three", "menu", "counter", "interrupt", "retry", "discard", "cut"] as const;
  const MENU = "[data-message-menu]";

  browserTest("waiting, one and three unconfirmed, menu and sheet, counter, after interrupt, retry check and discard", async () => {
    const out = path.resolve(process.env.LLV_EVIDENCE_DIR ?? path.join(process.env.TMPDIR ?? os.tmpdir(), "evidence"), "unconfirmed-delivery");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(path.join(process.env.TMPDIR ?? os.tmpdir(), "unconfirmed-browser"), FIXTURE);
    const sockets = ownedBrowserSocketEnvironment();
    const browser = await chromium.launch({ ...LAUNCH, env: sockets.env });
    const readings: Record<string, unknown> = {};
    const failures: string[] = [];
    try {
      for (const device of DEVICES) for (const lang of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const) {
        for (const [index, state] of STATES.entries()) {
          const name = `${lang}-${device.name}-${theme}-${index + 1}-${state}`;
          const count = state === "waiting" || state === "interrupt" ? 0 : state === "one" || state === "cut" ? 1 : 3;
          const { context, page, pageErrors } = await openFixture(browser,
            `${served.base}?case=unconfirmed-delivery&lang=${lang}&count=${count}${state === "counter" ? "&long=1" : state === "cut" ? "&cut=1" : ""}`,
            { width: device.width, height: device.height }, theme, lang, "reduce", device.touch);
          const fail = (why: string) => failures.push(`${name}: ${why}`);
          try {
            const phone = device.width < 640;
            await page.locator("[data-operator-delivery] [data-waiting-turn]").waitFor({ timeout: 180_000 });
            if (count) await page.locator("[data-unconfirmed-counter]").waitFor({ timeout: 10_000 });
            await page.evaluate(() => document.fonts.ready);
            const open = page.locator(`${MENU}:visible`);
            const choose = async (id: string, attr: string) => {
              await page.locator(`[data-unconfirmed-indicator='${id}']`).click();
              await page.locator(`[${attr}='${id}']`).click();
              await page.waitForFunction((target) => !document.querySelector(`[data-unconfirmed-message='${target}']`), id);
            };
            if (state === "menu") {
              /* Opening it moves no line of the feed. */
              const rows = () => page.evaluate(() => [...document.querySelectorAll("[data-feed-key]")].map((row) => Math.round(row.getBoundingClientRect().top)));
              const still = await rows();
              await page.locator("[data-unconfirmed-indicator='unconfirmed-m3']").click();
              await open.waitFor();
              if (JSON.stringify(await rows()) !== JSON.stringify(still)) fail("opening the menu moves the feed");
            } else if (state === "counter") {
              /* The reader has scrolled away: the counter brings the oldest
                 message back, and its own scroll must not close the menu. */
              await page.evaluate(() => { document.querySelector("[data-log-feed-scroller]")!.scrollTop = 0; });
              await page.waitForTimeout(100);
              await page.locator("[data-unconfirmed-counter]").click();
              await page.waitForTimeout(500);
              await page.locator(`${MENU}[data-message-menu-for='unconfirmed-m1-key']`).waitFor({ state: "visible" });
            } else if (state === "interrupt") {
              await page.locator("[data-waiting-turn]").click();
              await page.locator("[data-outbox-interrupt]").click();
              await page.locator("[data-operator-delivery=confirmed]").waitFor({ timeout: 10_000 });
            } else if (state === "cut") {
              /* The whole text arrives after the first paint; the reading is taken at the feed's end. */
              await page.waitForFunction(() => !document.querySelector("[data-unconfirmed-message] [data-user-bubble]")?.textContent?.includes("…"));
              await page.evaluate(() => { const feed = document.querySelector("[data-log-feed-scroller]")!; feed.scrollTop = feed.scrollHeight; });
            } else if (state === "retry") {
              await choose("unconfirmed-m2", "data-unconfirmed-retry");
            } else if (state === "discard") {
              await choose("unconfirmed-m3", "data-unconfirmed-discard");
            }
            await page.waitForTimeout(200);
            const reading = await page.evaluate(({ menu }) => {
              const visible = (element: Element) => {
                const box = element.getBoundingClientRect();
                const style = getComputedStyle(element);
                return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
              };
              const inView = (box: DOMRect) => box.left >= -0.5 && box.top >= -0.5 && box.right <= innerWidth + 0.5 && box.bottom <= innerHeight + 0.5;
              const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
              const latin: string[] = [];
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const text = node.textContent ?? "";
                if (!/[A-Za-z]/.test(text.replace(/\b(Claude|Codex)\b/g, "")) || !node.parentElement || !visible(node.parentElement)) continue;
                if (node.parentElement.closest("script, style, .sr-only")) continue;
                latin.push(text.trim());
              }
              const overlays = [...document.querySelectorAll(menu)].filter(visible);
              const controls = [...document.querySelectorAll("[data-unconfirmed-counter], [data-operator-delivery] > button, [data-own-steps] button")]
                .concat(overlays.flatMap((overlay) => [...overlay.querySelectorAll("[role=menuitem]")]))
                .filter(visible)
                .filter((element) => !overlays.length || overlays.some((overlay) => overlay.contains(element)))
                .map((element) => {
                  const box = element.getBoundingClientRect();
                  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
                  return { what: [...element.attributes].filter((attr) => attr.name.startsWith("data-")).map((attr) => attr.name).join(" ") || (element.textContent ?? "").trim(),
                    width: Math.round(box.width), height: Math.round(box.height), inView: inView(box), reached: Boolean(hit && element.contains(hit)) };
                });
              /* The desktop menu lies over the feed, and never over the controls of the message it belongs to. */
              const covers = overlays.filter((overlay) => overlay.hasAttribute("popover")).flatMap((overlay) => {
                const cover = overlay.getBoundingClientRect();
                return [...overlay.closest(".tl-own-main")!.querySelectorAll("button")].filter((button) => !overlay.contains(button) && overlap(button.getBoundingClientRect(), cover))
                  .map((button) => button.getAttribute("aria-label") ?? "button");
              });
              /* The desktop menu stands at the indicator that opened it. */
              const anchors = overlays.filter((overlay) => overlay.hasAttribute("popover")).map((overlay) => {
                const menuBox = overlay.getBoundingClientRect();
                const at = overlay.parentElement!.querySelector(":scope > button")!.getBoundingClientRect();
                const dx = Math.max(0, at.left - menuBox.right, menuBox.left - at.right);
                const dy = Math.max(0, at.top - menuBox.bottom, menuBox.top - at.bottom);
                return { menu: [menuBox.left, menuBox.top, menuBox.right, menuBox.bottom].map(Math.round),
                  indicator: [at.left, at.top, at.right, at.bottom].map(Math.round), distance: Math.round(Math.hypot(dx, dy) * 10) / 10 };
              });
              /* The words drawn, without the clock and what only a screen reader hears. */
              const wordsOf = (bubble: Element) => {
                const words = bubble.cloneNode(true) as HTMLElement;
                words.querySelectorAll(".sr-only, time").forEach((node) => node.remove());
                return (words.textContent ?? "").trim();
              };
              /* Every delivered own message: no indicator, and its copy at hand. */
              const delivered = [...document.querySelectorAll<HTMLElement>("[data-own-message]")]
                .filter((row) => !row.hasAttribute("data-unconfirmed-message")
                  && !row.querySelector("[data-operator-delivery]:not([data-operator-delivery=confirmed])"))
                .map((row) => ({ text: (() => {
                  const bubble = row.querySelector("[data-user-bubble]");
                  return bubble ? wordsOf(bubble).slice(0, 60) : "";
                })(),
                  indicator: Boolean(row.querySelector("[data-operator-delivery] > button")),
                  copy: [...row.querySelectorAll("[data-copy]")].some(visible) }));
              const probe = document.createElement("span");
              probe.className = "text-danger";
              document.body.append(probe);
              const danger = getComputedStyle(probe).color;
              probe.remove();
              const items = overlays.flatMap((overlay) => [...overlay.querySelectorAll<HTMLElement>("[role=menuitem]")]).map((item) => {
                const words = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
                let label: Text | null = null;
                for (let node = words.nextNode(); node && !label; node = words.nextNode()) if ((node.textContent ?? "").trim()) label = node as Text;
                return { text: (label?.textContent ?? "").trim(), danger: label?.parentElement ? getComputedStyle(label.parentElement).color === danger : false };
              });
              /* What stands at the foot of each message still on its way. */
              const lines = [...document.querySelectorAll<HTMLElement>("[data-operator-delivery] > button")].map((button) => {
                const line = button.querySelector<HTMLElement>("[data-delivery-line]");
                return { words: (line?.textContent ?? "").trim(), time: line?.querySelector("time")?.textContent ?? "",
                  glyphs: button.querySelectorAll("svg").length, cut: line ? line.scrollWidth > line.clientWidth + 1 && getComputedStyle(line).overflow !== "visible" : true };
              });
              const counter = document.querySelector("[data-unconfirmed-counter]");
              const steps = document.querySelector("[data-own-steps]");
              const root = document.getElementById("root")!;
              return {
                latin, controls, covers, anchors, delivered, items, lines,
                owedText: [...document.querySelectorAll("[data-unconfirmed-message] [data-user-bubble]")].map((bubble) => {
                  const words = bubble.cloneNode(true) as HTMLElement;
                  words.querySelectorAll("[data-operator-delivery]").forEach((node) => node.remove());
                  return (words.textContent ?? "").trim();
                }),
                overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
                unconfirmed: [...document.querySelectorAll("[data-unconfirmed-message]")].map((row) => row.getAttribute("data-unconfirmed-message")),
                history: [...document.querySelectorAll("[data-feed-key^='history-'] [data-user-bubble]")].map(wordsOf),
                waiting: document.querySelector("[data-feed-key='msg:waiting'] [data-operator-delivery]")?.getAttribute("data-operator-delivery") ?? null,
                indicatorsInBubbles: [...document.querySelectorAll("[data-operator-delivery]")].every((row) => row.closest("[data-user-bubble]")),
                counter: counter ? { text: (counter.textContent ?? "").trim(), label: counter.getAttribute("aria-label"),
                  besideSteps: Boolean(steps && counter.parentElement === steps.parentElement) } : null,
                tray: document.querySelectorAll("[data-runtime-receipt-stack], [data-delivery-check-card], [data-receipts-chip]").length,
                excerpt: [...document.querySelectorAll("[data-message-excerpt]")].filter(visible).map((node) => node.textContent)[0] ?? null,
                menuFor: overlays.map((overlay) => overlay.getAttribute("data-message-menu-for")),
                inDocumentRoot: overlays.every((overlay) => overlay.hasAttribute("popover") || !overlay.closest("[data-evidence-case]")),
                overlaysInView: overlays.every((overlay) => inView(overlay.getBoundingClientRect())),
                counts: { interrupts: root.dataset.interrupts ?? "{}", retries: root.dataset.retries ?? "{}", resends: root.dataset.resends ?? "{}", discards: root.dataset.discards ?? "{}" },
              };
            }, { menu: MENU });
            readings[name] = reading;
            await page.screenshot({ path: path.join(out, `${name}.png`) });
            if (pageErrors.length) fail(`page errors ${JSON.stringify(pageErrors)}`);
            if (reading.overflowX) fail(`page scrolls sideways by ${reading.overflowX}px`);
            if (lang === "uk" && reading.latin.length) fail(`visible text not in Ukrainian: ${JSON.stringify(reading.latin)}`);
            if (reading.tray) fail(`the list above the composer is drawn (${reading.tray} parts)`);
            if (!reading.indicatorsInBubbles) fail("an indicator stands outside its bubble");
            const owed = state === "one" || state === "cut" ? ["unconfirmed-m1"] : state === "retry" ? ["unconfirmed-m1", "unconfirmed-m3"]
              : state === "discard" ? ["unconfirmed-m1", "unconfirmed-m2"] : count ? ["unconfirmed-m1", "unconfirmed-m2", "unconfirmed-m3"] : [];
            if (JSON.stringify(reading.unconfirmed) !== JSON.stringify(owed)) fail(`unconfirmed rows ${JSON.stringify(reading.unconfirmed)}, expected ${JSON.stringify(owed)}`);
            if (owed.length) {
              if (reading.counter?.text !== String(owed.length)) fail(`counter reads «${reading.counter?.text}», expected ${owed.length}`);
              if (reading.counter?.label !== translate(lang, "composer.unconfirmed.counterAria", { count: owed.length })) fail(`counter is named «${reading.counter?.label}»`);
              if (!reading.counter?.besideSteps) fail("the counter is not beside the own-message navigator");
            } else if (reading.counter) fail("a counter is drawn with nothing to count");
            for (const line of reading.lines) if (!/\d/.test(line.time) || line.words.length < line.time.length + 8 || line.glyphs || line.cut) fail(`a message's state is not said in words: ${JSON.stringify(line)}`);
            if (reading.lines.length !== owed.length + (state === "interrupt" ? 0 : 1)) fail(`${reading.lines.length} status lines are drawn`);
            const owedWord = translate(lang, "composer.deliveryCheckEnded");
            if (reading.lines.filter((line) => line.words === `${line.time} · ${owedWord}`).length !== owed.length) fail(`status lines ${JSON.stringify(reading.lines)}`);
            if (state === "cut" && (reading.owedText[0]!.length <= 240 || reading.owedText[0]!.endsWith("…"))) fail(`the long message reads «${reading.owedText[0]}»`);
            if (reading.waiting !== (state === "interrupt" ? "confirmed" : "accepted")) fail(`the waiting message reads ${reading.waiting}`);
            const counts = Object.fromEntries(Object.entries(reading.counts).map(([key, value]) => [key, JSON.parse(value) as Record<string, number>]));
            if (Object.keys(counts.resends!).length) fail(`a resend skipped the original-key check: ${JSON.stringify(counts.resends)}`);
            const expectCounts = { interrupts: state === "interrupt" ? { "waiting-key": 1 } : {}, retries: state === "retry" ? { "unconfirmed-m2": 1 } : {},
              discards: state === "discard" ? { "unconfirmed-m3": 1 } : {} };
            for (const [key, value] of Object.entries(expectCounts)) if (JSON.stringify(counts[key]) !== JSON.stringify(value)) fail(`${key} ${JSON.stringify(counts[key])}, expected ${JSON.stringify(value)}`);
            const retried = UNCONFIRMED_TEXT[lang][1];
            if (state === "retry" && reading.history.filter((text) => text === retried).length !== 1) fail(`after the retry the history reads ${JSON.stringify(reading.history)}`);
            if (!reading.overlaysInView) fail("a menu leaves the window");
            if (!reading.inDocumentRoot) fail("the phone sheet is drawn inside the feed");
            for (const what of reading.covers) fail(`the menu covers «${what}»`);
            for (const anchor of reading.anchors) if (anchor.distance > 8) fail(`the menu stands ${anchor.distance}px from its indicator: ${JSON.stringify(anchor)}`);
            for (const row of reading.delivered) if (row.indicator || !row.copy) fail(`delivered «${row.text}» is drawn apart: ${JSON.stringify(row)}`);
            if (state === "interrupt" && !reading.delivered.some((row) => row.text === UNCONFIRMED_WAITING[lang])) fail("the released message is not drawn as delivered");
            const opened = state === "menu" ? "unconfirmed-m3-key" : state === "counter" ? "unconfirmed-m1-key" : null;
            if (opened) {
              if (JSON.stringify(reading.menuFor) !== JSON.stringify([opened])) fail(`open menus ${JSON.stringify(reading.menuFor)}, expected ${opened}`);
              const labels = reading.items.map((item) => item.text);
              const expected = [translate(lang, "runtime.receipt.retry"), translate(lang, "runtime.receipt.discard"), translate(lang, "common.copy")];
              if (JSON.stringify(labels) !== JSON.stringify(expected)) fail(`menu items ${JSON.stringify(labels)}, expected ${JSON.stringify(expected)}`);
              if (!reading.items[1]?.danger || reading.items[0]?.danger || reading.items[2]?.danger) fail(`only Discard is red: ${JSON.stringify(reading.items)}`);
              const first = UNCONFIRMED_TEXT[lang][opened === "unconfirmed-m3-key" ? 2 : 0];
              if (phone && reading.excerpt !== first) fail(`the sheet pins «${reading.excerpt}», expected the message's first line`);
            } else if (reading.menuFor.length) fail(`opened without a press: ${JSON.stringify(reading.menuFor)}`);
            for (const control of reading.controls) {
              if (!control.inView) continue;
              if (phone && (control.width < 44 || control.height < 44)) fail(`${control.what} is ${control.width}x${control.height}, under 44x44`);
              if (!control.reached) fail(`${control.what} is covered where it is pressed`);
            }
          } finally { await context.close(); }
        }
      }
    } finally {
      fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
      await browser.close(); sockets.close(); served.stop();
    }
    expect(failures).toEqual([]);
  }, 900_000);
});

const UNCONFIRMED_WAITING = { en: "Wait for the review, then publish.", uk: "Дочекайся рев’ю, тоді публікуй." } as const;

const UNCONFIRMED_TEXT = {
  en: [
    "Publish after review and add a line about the migration for those who skipped a version.",
    "And check whether the settings page broke on the phone.",
    "Leave the nightly check schedule as it is.",
  ],
  uk: [
    "Публікуй після рев’ю і додай рядок про міграцію для тих, хто пропустив версію.",
    "І глянь, чи не зламалася сторінка налаштувань на телефоні.",
    "Розклад нічних перевірок лиши як є.",
  ],
} as const;

/* The conversation as one line of points (docs/design/conversation-rewrite):
   the same talk written by Claude Code and by Codex, on the desktop and on the
   phone, and a turn each engine really ran, played back. Frames go to
   `$LLV_EVIDENCE_DIR/timeline`. */
describe("the timeline feed", () => {
  const OUT = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "timeline");
  const NOW = new Date("2026-12-22T09:30:00.000Z");
  const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 568 }];
  const LOOKS = [["en", "light"], ["uk", "dark"], ["en", "dark"], ["uk", "light"]] as const;
  const FEED = "[data-log-feed-scroller]";
  /* A frame shows its pictures: the ones on screen are decoded first. */
  const rest = (page: import("playwright-core").Page) => page.evaluate(async (selector) => {
    /* A lazy picture scrolled out behind the window's header is never loaded, so nobody waits for it. */
    const from = document.querySelector(selector)?.getBoundingClientRect().top ?? 0;
    const shown = [...document.images].filter((image) => { const at = image.getBoundingClientRect(); return at.width && at.bottom > (image.closest(selector) ? from : 0) && at.top < window.innerHeight; });
    await Promise.all(shown.map((image) => image.decode().catch(() => undefined)));
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  }, FEED);

  /** What a frame must hold at every place the feed can rest. */
  const measure = (page: import("playwright-core").Page) => page.evaluate(async (selector) => {
    const scroller = document.querySelector<HTMLElement>(selector)!;
    const phone = window.innerWidth < 768;
    const faults: string[] = [];
    const box = (element: Element) => element.getBoundingClientRect();
    const wayBack = document.querySelector<HTMLElement>("[data-feed-jump-strip]");
    if (wayBack) {
      /* One place, and nothing of the feed drawn under it: the band it floats in is clear. */
      const pill = box(wayBack.querySelector("[data-feed-jump-pill]")!), feed = box(scroller);
      const [right, bottom] = [Math.round(feed.right - pill.right), Math.round(feed.bottom - pill.bottom)];
      if (right !== 12 || bottom !== 6) faults.push(`the way back stands ${right} px from the right and ${bottom} px from the bottom`);
      const clear = Number(getComputedStyle(scroller).maskImage.match(/rgba\(0, 0, 0, 0\) calc\(100% - ([\d.]+)px\)\)$/)?.[1]);
      if (!(feed.bottom - clear <= pill.top + 0.5)) faults.push(`the feed is drawn ${pill.bottom - pill.top - clear} px under the way back (${getComputedStyle(scroller).maskImage})`);
    } else if (scroller.scrollHeight > scroller.clientHeight) {
      /* At its end the feed starts with a whole line, under the pinned head too. */
      const top = box(scroller).top + scroller.clientTop;
      const head = [...scroller.querySelectorAll<HTMLElement>("[data-answer-head]")].find((element) => Math.abs(box(element).top - top) <= 1);
      const edge = head ? box(head).bottom : top;
      for (const words = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT); words.nextNode();) {
        const parent = words.currentNode.parentElement!;
        if (!words.currentNode.textContent?.trim() || head?.contains(parent) || parent.closest(".sr-only, [data-detail-output]")) continue;
        const range = document.createRange();
        range.selectNodeContents(words.currentNode);
        const cut = [...range.getClientRects()].find((line) => line.width > 1 && line.top < edge - 1.5 && line.bottom > edge + 1.5);
        if (cut) faults.push(`the feed's first line is cut: "${words.currentNode.textContent.slice(0, 40)}" shows ${Math.round(cut.bottom - edge)} of ${Math.round(cut.height)} px`);
      }
    }
    const name = (element: Element) => `${element.className || element.tagName} "${(element.textContent ?? "").slice(0, 40)}"`;
    if (document.documentElement.scrollWidth > window.innerWidth) faults.push(`the page scrolls sideways to ${document.documentElement.scrollWidth}`);
    if (scroller.scrollWidth > scroller.clientWidth) faults.push(`the feed scrolls sideways to ${scroller.scrollWidth}`);
    for (const element of scroller.querySelectorAll<HTMLElement>(".tl-line, .tl-head, .tl-own, .tl-prose, .tl-thought, .tl-figures, .tl-icon, .tl-status")) {
      const { left, right, width } = box(element);
      if (width && (left < box(scroller).left - 0.5 || right > box(scroller).left + scroller.clientWidth + 0.5)) faults.push(`${name(element)} leaves the feed`);
    }
    for (const line of scroller.querySelectorAll<HTMLElement>(".tl-line")) {
      const cut = line.querySelector(".tl-cut, .tl-whole"), figures = line.querySelector(".tl-figures");
      if (cut && figures && box(cut).right > box(figures).left + 0.5) faults.push(`${name(line)} runs into its figures`);
      if (!line.querySelector(".tl-whole") && !line.matches(".tl-failed") && box(line).height > (phone ? 44.5 : 28.5)) faults.push(`${name(line)} takes ${box(line).height} px`);
    }
    for (const row of scroller.querySelectorAll<HTMLElement>(".tl-row, .tl-head, .tl-own-main")) {
      const parts = [...row.children].filter((part) => box(part).width && getComputedStyle(part).position !== "absolute");
      for (let i = 1; i < parts.length; i += 1) if (box(parts[i - 1]!).right > box(parts[i]!).left + 0.5 && box(parts[i - 1]!).bottom > box(parts[i]!).top + 0.5) faults.push(`${name(parts[i - 1]!)} covers ${name(parts[i]!)}`);
    }
    for (const cause of scroller.querySelectorAll<HTMLElement>(".tl-cause")) if (cause.scrollWidth > cause.clientWidth + 1 || cause.scrollHeight > cause.clientHeight + 1) faults.push(`${name(cause)} is cut`);
    /* The words themselves: a sortable heading holds them in its button. */
    for (const cell of scroller.querySelectorAll<HTMLElement>(".tl-prose :is(th, td)")) for (const words = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT); words.nextNode();) {
      const text = words.currentNode;
      if (/\s/.test(text.textContent ?? "")) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      if (range.getClientRects().length > 1) faults.push(`a table breaks "${text.textContent}" in two`);
    }
    if (phone) for (const button of scroller.querySelectorAll<HTMLElement>(".tl button:not(.tl-tile), .tl a.tl-line")) {
      const { width, height } = box(button);
      if (width && (height < 43.5 || width < 43.5)) faults.push(`${name(button)} is ${Math.round(width)}×${Math.round(height)}`);
    }
    if (phone) for (const prose of scroller.querySelectorAll<HTMLElement>(".tl-prose")) if (box(prose).left > 32.5) faults.push(`an answer starts ${box(prose).left} px from the edge`);
    const ground = getComputedStyle(document.documentElement).getPropertyValue("--color-canvas").trim();
    let under: HTMLElement | null = scroller;
    while (under && /^(transparent|rgba\(.*, 0\))$/.test(getComputedStyle(under).backgroundColor)) under = under.parentElement;
    const probe = document.createElement("i");
    probe.style.background = "var(--color-canvas)";
    document.body.append(probe);
    if (under && getComputedStyle(under).backgroundColor !== getComputedStyle(probe).backgroundColor) faults.push(`the feed lies on ${getComputedStyle(under).backgroundColor}, not on the canvas ${ground}`);
    probe.remove();
    return {
      faults,
      rows: [...scroller.querySelectorAll<HTMLElement>("[data-row-key]")].map((row) => `${row.dataset.feedKind}: ${[...row.querySelectorAll("[data-call-title], [data-block-line] > .tl-cut, [data-tts-body], .tl-thought, .tl-own-body > span, .tl-own-line > :first-child, [data-context-tokens], [data-duration]")].map((part) => part.textContent).join(" / ")}`),
      height: scroller.scrollHeight, view: scroller.clientHeight,
    };
  }, FEED);

  for (const { width, height } of SIZES) browserTest(`Claude and Codex read alike at ${width}×${height}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const faults: string[] = [];
    try {
      const looks = (["work", "done"] as const).flatMap((scene) => LOOKS.flatMap(([lang, theme]) => (["pane", "orchestrator"] as const)
        .filter((surface) => surface === "pane" || (scene === "work" && theme === "dark")).map((surface) => ({ scene, lang, theme, surface }))));
      /* Every look is a page of its own, so they are drawn side by side. */
      await Promise.all(looks.map(async ({ scene, lang, theme, surface }) => {
        const read: string[][] = [];
        const fields: number[] = [];
        for (const engine of ["claude", "codex"] as const) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${engine}&scene=${scene}&lang=${lang}&surface=${surface}`,
            { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
          try {
            const at = `${engine}-${surface}-${scene}-${width}-${lang}-${theme}`;
            await page.locator("[data-live-point], [data-answer]").last().waitFor();
            await rest(page);
            const { faults: found, rows, height: tall, view } = await measure(page);
            faults.push(...found.map((fault) => `${at}: ${fault}`), ...pageErrors.map((error) => `${at}: ${error}`));
            read.push(rows);
            fields.push(await page.locator(".fld-form .fld-frame").evaluate((field) => Math.round(field.getBoundingClientRect().top)));
            /* The end first, then a screen at a time up to the start. */
            const screens = surface === "orchestrator" ? 1 : width === 1440 ? 3 : 5;
            for (let shot = 0; shot < screens; shot += 1) {
              /* The end is where the feed itself came to rest. */
              if (shot) await page.evaluate(([selector, top]) => {
                const scroller = document.querySelector(selector as string)!;
                /* The reader's own hand lets go of the end first. */
                if (scroller.scrollHeight - scroller.clientHeight - (top as number) > 4) scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
                scroller.scrollTop = top as number;
              }, [FEED, Math.max(0, tall - view - shot * view * 0.86)] as const);
              await rest(page);
              faults.push(...(await measure(page)).faults.map((fault) => `${at}-${shot}: ${fault}`));
              await page.screenshot({ path: path.join(OUT, `${at}-${shot}.png`) });
            }
          } finally { await context.close(); }
        }
        if (fields[0] !== fields[1]) faults.push(`${surface}-${scene}-${lang}: the field starts at ${fields[0]} in Claude, at ${fields[1]} in Codex`);
        /* The two engines count context in their own way; everything a reader reads is the same. */
        const words = (rows: string[]) => rows.map((row) => row.replace(/\s\/\s[^/]*(tok|ток)[^/]*/g, "").replace(/, (lines|рядки) 1–200/, ""));
        const [claude, codex] = [words(read[0]!), words(read[1]!)];
        claude.forEach((row, at) => { if (row !== codex[at]) faults.push(`${surface}-${scene}-${lang}: Claude reads "${row}", Codex "${codex[at]}"`); });
        if (claude.length !== codex.length) faults.push(`${surface}-${scene}-${lang}: ${claude.length} rows in Claude, ${codex.length} in Codex`);
      }));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  for (const engineName of ENGINES) browserTest(`every kind of message says who sent it and when, in ${engineName}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await launchEngine(engineName);
    const faults: string[] = [];
    try {
      /* Tall enough that every message is in view at once. */
      const places = [["wide", 1440, 3700, ""], ["column", 900, 3300, "&column=1"], ["phone", 390, 4000, ""]] as const;
      for (const [place, width, height, query] of places) await sideBySide(engineName, LOOKS.flatMap(([lang, theme]) => (["claude", "codex"] as const).map((engine) => ({ lang, theme, engine }))), async ({ lang, theme, engine }) => {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&scene=people&engine=${engine}&lang=${lang}${query}`,
          { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
        try {
          const at = `people-${engineName}-${place}-${engine}-${lang}-${theme}`;
          await page.locator("[data-operator-delivery=confirmed]").first().waitFor({ state: "attached" });
          await rest(page);
          const read = await senderFaults(page, true);
          faults.push(...read.faults.map((fault) => `${at}: ${fault}`), ...pageErrors.map((error) => `${at}: ${error}`));
          if (read.messages !== 8 || read.unnamed !== 1) faults.push(`${at}: ${read.messages} messages of a person, ${read.unnamed} without a name`);
          await page.screenshot({ path: path.join(OUT, `${at}.png`) });
        } finally { await context.close(); }
      });
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  for (const engineName of ENGINES) browserTest(`a picture sent alone, and a command written after a message, in ${engineName}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await launchEngine(engineName);
    const faults: string[] = [];
    try {
      for (const [place, width, height] of [["wide", 1440, 900], ["phone", 390, 844]] as const) await sideBySide(engineName, LOOKS.flatMap(([lang, theme]) =>
        ([["picture", "claude"], ["picture", "codex"], ["order", "claude"]] as const).map(([scene, engine]) => ({ lang, theme, scene, engine }))), async ({ lang, theme, scene, engine }) => {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&scene=${scene}&engine=${engine}&lang=${lang}`,
            { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
          try {
            const at = `${scene}-${engineName}-${place}-${engine}-${lang}-${theme}`;
            await page.locator("[data-answer]").first().waitFor();
            await page.locator(".tl-own-time").first().waitFor({ timeout: 5000 }).catch(() => undefined);
            await rest(page);
            const read = await senderFaults(page, true);
            faults.push(...read.faults.map((fault) => `${at}: ${fault}`), ...pageErrors.map((error) => `${at}: ${error}`));
            if (read.messages !== 1 || read.unnamed) faults.push(`${at}: ${read.messages} messages of a person, ${read.unnamed} without a name`);
            if (scene === "order") {
              const rows = await page.evaluate(() => [...document.querySelectorAll("[data-row-key]")].map((row) => row.querySelector(".tl-own-root") ? "message"
                : /bun test/.test(row.textContent!) ? "early" : /git status/.test(row.textContent!) ? "late" : "answer"));
              if (rows.join() !== "early,message,late,answer") faults.push(`${at}: the rows are ${rows.join()}`);
            }
            await page.screenshot({ path: path.join(OUT, `${at}.png`) });
          } finally { await context.close(); }
        });
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  browserTest("every kind of call is one line in both engines, folded under the heaviest one's colour", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const faults: string[] = [];
    try {
      const looks = SIZES.flatMap((size) => LOOKS.map(([lang, theme]) => ({ ...size, lang, theme })));
      const draw = async ({ width, height, lang, theme }: (typeof looks)[number]) => {
        const read: Record<string, string[]>[] = [];
        for (const engine of ["claude", "codex"] as const) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${engine}&scene=kinds&lang=${lang}`, { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
          const at = `kinds-${engine}-${width}-${lang}-${theme}`;
          const frame = async (state: string) => {
            await rest(page);
            faults.push(...(await measure(page)).faults.map((fault) => `${at} ${state}: ${fault}`));
            await page.screenshot({ path: path.join(OUT, `${at}-${state}.png`) });
          };
          try {
            const line = page.locator("[data-block-line]");
            await line.waitFor();
            const total = line.locator("[data-context-tokens]");
            const red = await total.evaluate((node) => {
              const probe = document.createElement("i");
              probe.style.color = "var(--color-danger)";
              document.body.append(probe);
              const same = getComputedStyle(node).color === getComputedStyle(probe).color;
              probe.remove();
              return same;
            });
            if (!red) faults.push(`${at}: the folded total is not in the heaviest call's red`);
            await frame("folded");
            await line.click();
            await page.waitForTimeout(400);
            const calls = page.locator("[data-row-key]:has([data-block-line]) [data-call]");
            read.push(await page.evaluate(() => ({
              alone: [...document.querySelectorAll<HTMLElement>("[data-row-key]:not(:has([data-block-line])) :is([data-call-title], .tl-cut)")].map((node) => node.textContent!.replace(/ · \{.*$/, "")),
              titles: [...document.querySelectorAll<HTMLElement>("[data-row-key]:has([data-block-line]) [data-call-title]")].map((node) => node.textContent!.replace(/, (lines|рядки) 1–200$/, "")),
              figures: [...document.querySelectorAll<HTMLElement>("[data-row-key]:has([data-block-line]) [data-call] [data-figures]")].map((node) => `${node.textContent} ${node.querySelector<HTMLElement>("[data-band]")?.dataset.band}`),
            })));
            const last = read.at(-1)!;
            const bands = new Set(last.figures!.map((words) => words.at(-1)));
            if (await calls.count() !== Object.keys(KIND_TOKENS).length || last.titles!.length !== Object.keys(KIND_TOKENS).length) faults.push(`${at}: ${await calls.count()} rows and ${last.titles!.length} titles`);
            if (["0", "1", "2", "3"].some((band) => !bands.has(band))) faults.push(`${at}: the calls stand in bands ${[...bands].join(", ")} only`);
            await frame("open");
            /* What the window could not hold, a screen further. */
            if (!await calls.last().evaluate((row, selector) => row.getBoundingClientRect().bottom <= document.querySelector(selector)!.getBoundingClientRect().bottom, FEED)) {
              await calls.last().evaluate((row) => row.scrollIntoView({ block: "center" }));
              await page.waitForTimeout(200);
              await frame("open-end");
            }
            faults.push(...pageErrors.map((error) => `${at}: ${error}`));
          } finally { await context.close(); }
        }
        if (JSON.stringify(read[0]) !== JSON.stringify(read[1])) faults.push(`kinds-${width}-${lang}: Claude reads ${JSON.stringify(read[0])}, Codex ${JSON.stringify(read[1])}`);
      };
      await Promise.all(looks.map(draw));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 120_000);

  browserTest("what a press opens fits its row, and new rows are counted below a reader", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const faults: string[] = [];
    try {
      const looks = SIZES.flatMap((size) => ([["en", "light", "claude"], ["uk", "dark", "codex"]] as const).map(([lang, theme, engine]) => ({ ...size, lang, theme, engine })));
      await Promise.all(looks.map(async ({ width, height, lang, theme, engine }) => {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${engine}&scene=work&lang=${lang}`, { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
        const at = `${engine}-${width}-${lang}-${theme}`;
        const frame = async (state: string) => {
          await rest(page);
          const { faults: found } = await measure(page);
          faults.push(...found.map((fault) => `${at} ${state}: ${fault}`));
          await page.screenshot({ path: path.join(OUT, `open-${at}-${state}.png`) });
        };
        /** The row pressed stays under the finger while it opens. */
        const press = async (selector: string, state: string) => {
          const target = page.locator(selector).last();
          /* At the end the feed is followed; further up the reader's own hand let go of it. */
          if (state !== "end") await target.evaluate((row, feed) => {
            row.closest(feed)!.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
            row.scrollIntoView({ block: "center" });
          }, FEED);
          await page.waitForTimeout(400);
          /* Where the row stands under the finger, after the driver has reached it. */
          const row = (await target.elementHandle())!;
          await row.evaluate((node) => node.addEventListener("pointerdown", () => { node.setAttribute("data-pressed-at", String(node.getBoundingClientRect().top)); }, { capture: true, once: true }));
          await target.click();
          await rest(page);
          const moved = Math.round(await row.evaluate((node) => node.getBoundingClientRect().top - Number(node.getAttribute("data-pressed-at"))));
          if (Math.abs(moved) > 1) faults.push(`${at} ${state}: the pressed row moved ${moved} px`);
          await frame(state);
        };
        try {
          await page.locator("[data-live-point]").waitFor();
          await rest(page);
          await press("[data-call]:not([data-failed]):not([data-agent-row]) > .tl-body > button", "end");
          await press("[data-block-line]", "block");
          if (await page.locator("[data-block=open]").count() !== 1) faults.push(`${at}: the pressed block did not open`);
          await press("[data-failed] .tl-failed", "failure");
          if (!/184[.,]20/.test(await page.locator("[data-detail-output]").last().innerText())) faults.push(`${at}: the opened failure does not show its output`);
          await press("[data-call]:not([data-failed]):not([data-agent-row]) > .tl-body > button[aria-expanded=false]", "command");
          await page.locator("[data-step-menu]").last().scrollIntoViewIfNeeded();
          await page.locator("[data-step-menu]").last().click();
          const menu = (await page.locator(".tl-menu:popover-open").boundingBox())!;
          if (menu.x < 0 || menu.y < 0 || menu.x + menu.width > width || menu.y + menu.height > height) faults.push(`${at}: the step's menu leaves the window`);
          const words = (await page.locator("[data-failed] .tl-failed").last().boundingBox())!;
          if (menu.y < words.y + words.height && words.y < menu.y + menu.height) faults.push(`${at}: the step's menu lies on its own step`);
          await frame("menu");
          await page.keyboard.press("Escape");
          /* A folded line passing under the top edge stays folded. */
          const folded = page.locator("[data-block=folded]");
          const count = await folded.count();
          if (!count) faults.push(`${at}: no folded block to scroll past`);
          else {
            await folded.first().evaluate((node, selector) => {
              const scroller = node.closest(selector)!;
              scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
              scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 8;
            }, FEED);
            await page.waitForTimeout(150);
            if (await folded.count() !== count) faults.push(`${at}: a folded block opened by itself at the top edge`);
          }
          /* A reader further up is told how much came, and is left in place. */
          await page.evaluate((selector) => {
            const scroller = document.querySelector(selector)!;
            scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
            scroller.scrollTop = 200;
          }, FEED);
          await page.waitForTimeout(700);
          const before = await page.locator(FEED).evaluate((node) => node.scrollTop);
          await page.evaluate(() => (window as unknown as { timeline: { arrive(kind: string): void } }).timeline.arrive("say"));
          await rest(page);
          if (await page.locator(FEED).evaluate((node) => node.scrollTop) !== before) faults.push(`${at}: an arriving answer moved the reader`);
          const pill = (await page.locator("[data-feed-jump-pill]").innerText()).trim();
          if (pill !== translate(lang, "feed.newCount", { count: 1 })) faults.push(`${at}: the way back reads "${pill}"`);
          await frame("new");
          faults.push(...pageErrors.map((error) => `${at}: ${error}`));
        } finally { await context.close(); }
      }));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 120_000);

  for (const engine of ["claude", "codex"] as const) for (const width of [1440, 390]) browserTest(`a recorded ${engine} turn plays back without a jump at ${width} px`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const thoughts of [0, 1]) for (const reader of ["end", "middle"] as const) {
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${engine}&scene=live&lang=en&thoughts=${thoughts}`,
          { width, height: width === 390 ? 844 : 900 }, "light", "en", "no-preference", width < 768);
        try {
          await page.locator("[data-live-point]").waitFor();
          await rest(page);
          if (reader === "middle") {
            await page.locator(FEED).hover();
            await page.mouse.wheel(0, -500);
            await page.waitForTimeout(400);
          }
          /* Every painted frame of the playback, read in the page: which row
             stands where, and whether a row became another element. */
          const read = await page.evaluate(async ({ selector, following }) => {
            const scroller = document.querySelector<HTMLElement>(selector)!;
            const nodes = new Map<string, Element>(), born = new Map<string, string>();
            const out = { frames: 0, remounted: [] as string[], left: [] as string[], offEnd: -Infinity, moved: [] as string[], down: [] as string[], blank: 0 };
            let before: Map<string, number> | null = null;
            let on = true;
            const top = scroller.getBoundingClientRect().top;
            const watch = () => {
              out.frames += 1;
              const now = new Map<string, number>();
              for (const row of scroller.querySelectorAll<HTMLElement>("[data-row-key]")) {
                const key = row.dataset.rowKey!;
                const known = nodes.get(key);
                if (known && known !== row && known.isConnected) out.remounted.push(`two ${key}`);
                else if (known && known !== row) out.remounted.push(key);
                nodes.set(key, row);
                born.set(key, row.dataset.feedKind!);
                now.set(key, row.getBoundingClientRect().top - top);
              }
              for (const key of before?.keys() ?? []) if (!now.has(key)) out.left.push(`${born.get(key)} ${key}`);
              const visible = [...now].filter(([key, at]) => at > -40 && at < scroller.clientHeight && before?.has(key));
              if (!now.size) out.blank += 1;
              if (following) {
                /* The end is the live point; the phone may rest a few pixels of
                   the blank under it short, so that its first line is whole. */
                const point = scroller.querySelector("[data-live-point]");
                if (point) out.offEnd = Math.max(out.offEnd, Math.round(point.getBoundingClientRect().bottom - top - scroller.clientHeight));
                /* A follower's feed only ever goes up. */
                for (const [key, at] of visible) if (at - before!.get(key)! > 1) out.down.push(`${key} +${Math.round(at - before!.get(key)!)}`);
              } else for (const [key, at] of visible) if (Math.abs(at - before!.get(key)!) > 1) out.moved.push(`${key} ${Math.round(at - before!.get(key)!)}`);
              before = now;
            };
            /* The feed settles its place in a resize observer, after layout and
               before paint. One made later reads what that frame paints. */
            const beat = document.body.appendChild(document.createElement("i"));
            beat.style.cssText = "position:fixed;left:-9px;top:0;height:1px;width:1px";
            const seen = new ResizeObserver(watch);
            seen.observe(beat);
            const tick = () => { beat.style.width = beat.style.width === "1px" ? "2px" : "1px"; if (on) requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
            const steps = await (window as unknown as { timeline: { play(every: number): Promise<number> } }).timeline.play(60);
            await new Promise((resolve) => setTimeout(resolve, 200));
            on = false;
            seen.disconnect();
            return { ...out, steps, rows: nodes.size };
          }, { selector: FEED, following: reader === "end" });
          await page.screenshot({ path: path.join(OUT, `play-${engine}-${width}-${reader}${thoughts ? "-thoughts" : ""}.png`) });
          fs.writeFileSync(path.join(OUT, `play-${engine}-${width}-${reader}${thoughts ? "-thoughts" : ""}.json`), JSON.stringify(read, null, 1));
          expect(read.steps).toBeGreaterThan(40);
          expect(read.frames).toBeGreaterThan(100);
          expect({ thoughts, reader, remounted: read.remounted, left: read.left, blank: read.blank, down: read.down, moved: read.moved, atEnd: reader === "middle" || read.offEnd <= 0, pageErrors })
            .toEqual({ thoughts, reader, remounted: [], left: [], blank: 0, down: [], moved: [], atEnd: true, pageErrors: [] });
        } finally { await context.close(); }
      }
    } finally { await browser.close(); served.stop(); }
  }, 120_000);

  /* The operator's rule, the same in every conversation: the last block is
     seen in full while nothing follows it and the turn runs, and is one line
     from then on; a press opens it again. */
  for (const { width, height } of SIZES) browserTest(`the last block is whole until anything follows it, at ${width}×${height}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const faults: string[] = [];
    try {
      const looks = (["claude", "codex"] as const).flatMap((engine) => (["pane", "orchestrator"] as const).flatMap((surface) => ([["en", "light"], ["uk", "dark"]] as const)
        .map(([lang, theme]) => ({ engine, surface, lang, theme }))));
      await Promise.all(looks.map(async ({ engine, surface, lang, theme }) => {
        const at = `fold-${engine}-${surface}-${width}-${lang}-${theme}`;
        /* `text`: words arrive after the last block. `end`: the turn ends with the block last. */
        for (const after of ["text", "end"] as const) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${engine}&scene=work&lang=${lang}&surface=${surface}`,
            { width, height }, theme, lang, "reduce", width < 768, 1, NOW);
          const frame = async (state: string) => {
            await rest(page);
            const { faults: found } = await measure(page);
            faults.push(...found.map((fault) => `${at} ${state}: ${fault}`));
            await page.screenshot({ path: path.join(OUT, `${at}-${state}.png`) });
          };
          /** Folded lines, opened ones, calls drawn, and whether the end is in view. */
          const read = () => page.evaluate((selector) => {
            const scroller = document.querySelector<HTMLElement>(selector)!;
            return { folded: scroller.querySelectorAll("[data-block=folded]").length, opened: scroller.querySelectorAll("[data-block=open]").length,
              calls: scroller.querySelectorAll("[data-call]").length, thoughts: scroller.querySelectorAll(".tl-thought").length,
              /* The phone may rest a few pixels of the blank under the last row short, so that its first line is whole. */
              left: Math.round([...scroller.querySelectorAll("[data-row-key]")].at(-1)!.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom) };
          }, FEED);
          try {
            await page.locator("[data-live-point]").waitFor();
            await rest(page);
            const working = await read();
            if (after === "text") {
              await frame("1-working");
              if (!working.thoughts) faults.push(`${at}: no thought in the feed`);
            }
            await page.evaluate((kind) => (window as unknown as { timeline: { arrive(kind: string): void } }).timeline.arrive(kind), after === "text" ? "say" : "end");
            await page.waitForFunction(([selector, was]) => document.querySelectorAll(`${selector} [data-block=folded]`).length > (was as number), [FEED, working.folded] as const, { timeout: 5_000 });
            await page.waitForTimeout(300);
            const folded = await read();
            await frame(after === "text" ? "2-after-text" : "3-finished");
            if (folded.folded !== working.folded + 1 || folded.calls >= working.calls) faults.push(`${at} ${after}: ${JSON.stringify({ working, folded })}`);
            if (folded.left > 0) faults.push(`${at} ${after}: ${folded.left} px of the last row are under the edge`);
            if (after === "end") {
              await page.locator("[data-block-line]").last().click();
              await page.waitForTimeout(300);
              const opened = await read();
              await frame("4-opened");
              if (opened.opened !== 1 || opened.calls !== working.calls) faults.push(`${at} opened: ${JSON.stringify({ working, opened })}`);
            }
            faults.push(...pageErrors.map((error) => `${at}: ${error}`));
          } finally { await context.close(); }
        }
      }));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 120_000);

  /* ── The message field ──────────────────────────────────────────────── */

  type Page = import("playwright-core").Page;
  type Surface = "pane" | "orchestrator";
  const FIELD_LOOKS = [
    { lang: "en", theme: "light", engine: "claude", surface: "pane" }, { lang: "uk", theme: "dark", engine: "codex", surface: "orchestrator" },
    { lang: "en", theme: "dark", engine: "codex", surface: "pane" }, { lang: "uk", theme: "light", engine: "claude", surface: "orchestrator" },
  ] as const;
  const LONG = {
    en: "Here is how I see it.\nFirst, the buyer has to get the letter with the order number, and only one letter.\nSecond, the manager should see the reason next to the order, in plain words, without opening the payment log.\nThird, go through the 17 old orders by hand and write to me which of them were already delivered, because we will not refund those.\nAnd write to me separately as soon as all checkout tests pass.",
    uk: "Ось як я це бачу.\nПерше: покупець має отримати лист із номером замовлення, і тільки один лист.\nДруге: менеджер має бачити причину поруч із замовленням, простими словами, не відкриваючи журнал платежів.\nТретє: пройди 17 старих замовлень вручну й напиши мені, які з них уже доставлені, бо за них гроші не повертаємо.\nІ напиши мені окремо, щойно всі перевірки каси пройдуть.",
  } as const;
  const ABOUT = { en: "Compare these six screens. Where do we lose people?", uk: "Порівняй ці шість знімків. Де ми губимо людей?" } as const;
  /** What a phone's keyboard takes: 336 px on a full screen, 253 px on a short one. */
  const KEYBOARD: Record<number, number> = { 844: 336, 568: 253 };

  /** The keyboard as iOS opens it: only the visual viewport gets shorter. It is drawn, so a frame shows what it covers. */
  const keyboard = async (page: Page, height: number) => {
    await page.evaluate((taken) => {
      const visual = window.visualViewport!;
      document.querySelector("[data-drawn-keyboard]")?.remove();
      if (!taken) delete (visual as unknown as { height?: number }).height;
      else {
        Object.defineProperty(visual, "height", { configurable: true, value: innerHeight - taken });
        const drawn = document.createElement("div");
        drawn.dataset.drawnKeyboard = "";
        drawn.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${taken}px;background:#8b8f99;pointer-events:none;z-index:2147483647`;
        document.body.append(drawn);
      }
      visual.dispatchEvent(new Event("resize"));
    }, height);
    await page.waitForTimeout(200);
  };

  /** Six pictures of the proportions people send: phone screens, a desktop, a square, a chart, a receipt. */
  const sixPictures = async (page: Page) => {
    const drawn = await page.evaluate(() => [[390, 844], [1280, 800], [390, 844], [800, 800], [1400, 640], [420, 900]].map(([width, height], at) => {
      const canvas = document.createElement("canvas");
      canvas.width = width!; canvas.height = height!;
      const context = canvas.getContext("2d")!;
      context.fillStyle = `hsl(${at * 57} 45% 88%)`; context.fillRect(0, 0, width!, height!);
      context.fillStyle = `hsl(${at * 57} 60% 38%)`; context.fillRect(0, 0, width!, height! * 0.12);
      for (let row = 0; row < 6; row += 1) context.fillRect(width! * 0.08, height! * (0.22 + row * 0.12), width! * (0.8 - (row % 3) * 0.2), height! * 0.04);
      /* A border of its own shows a cropped edge. */
      context.lineWidth = Math.max(width!, height!) / 60; context.strokeStyle = "#d3125c"; context.strokeRect(0, 0, width!, height!);
      return canvas.toDataURL("image/png").split(",")[1]!;
    }));
    await page.setInputFiles('.fld-form input[type="file"]', drawn.map((data, at) => ({ name: `screen-${at + 1}.png`, mimeType: "image/png", buffer: Buffer.from(data, "base64") })));
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length === 6);
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('[data-testid="attachment-tile"] img')].every((img) => img.complete && img.naturalWidth > 0));
    await rest(page);
  };

  /** What holds for the field in every state it can stand in. */
  const fieldFaults = (page: Page) => page.evaluate((selector) => {
    const faults: string[] = [];
    const phone = window.innerWidth < 768;
    const drawn = document.querySelector("[data-drawn-keyboard]")?.getBoundingClientRect().top ?? window.innerHeight;
    const form = document.querySelector<HTMLElement>(".fld-form")!, field = form.querySelector("textarea")!, feed = document.querySelector<HTMLElement>(selector)!;
    const box = (element: Element) => element.getBoundingClientRect();
    const name = (element: Element) => `${element.getAttribute("aria-label") ?? element.className} "${(element.textContent ?? "").slice(0, 30)}"`;
    const shown = (element: Element) => box(element).width > 0 && box(element).height > 0 && element.checkVisibility({ visibilityProperty: true });
    const colour = (value: string) => { const [r, g, b, a = 1] = value.match(/[\d.]+/g)!.map(Number); return value.startsWith("color(") ? [r! * 255, g! * 255, b! * 255, a] : [r!, g!, b!, a]; };
    const light = (rgb: number[]) => rgb.slice(0, 3).map((part) => part / 255).map((part) => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4).reduce((sum, part, at) => sum + part * [0.2126, 0.7152, 0.0722][at]!, 0);
    const ground = (element: Element) => {
      const layers: number[][] = [];
      for (let at: Element | null = element; at; at = at.parentElement) { const own = colour(getComputedStyle(at).backgroundColor); if (own[3]) layers.push(own); if (own[3] === 1) break; }
      return layers.reverse().reduce((under, over) => under.map((part, at) => part * (1 - over[3]!) + over[at]! * over[3]!), [255, 255, 255]);
    };
    const contrast = (ink: number[], under: number[]) => { const over = under.map((part, at) => part * (1 - ink[3]!) + ink[at]! * ink[3]!); const [a, b] = [light(over), light(under)].sort((x, y) => y - x); return (a! + 0.05) / (b! + 0.05); };

    if (document.documentElement.scrollWidth > innerWidth) faults.push(`the page scrolls sideways to ${document.documentElement.scrollWidth}`);
    if (window.scrollY || document.scrollingElement!.scrollTop) faults.push(`the page scrolled by ${window.scrollY}`);
    if (form.scrollHeight > form.clientHeight + 1) faults.push(`the field's form hides ${form.scrollHeight - form.clientHeight} px of itself`);
    if (box(form).bottom > drawn + 1) faults.push(`the field ends ${Math.round(box(form).bottom - drawn)} px under the keyboard`);
    /* A line scrolled out of its list is out of sight with its controls. */
    const listed = (element: Element) => { const list = element.closest("[data-lines]"); return !list || (box(element).top >= box(list).top - 1 && box(element).bottom <= box(list).bottom + 1); };
    const controls = [...form.querySelectorAll<HTMLElement>("button, a")].filter((control) => shown(control) && listed(control));
    for (const control of controls) {
      const at = box(control);
      if (at.left < -0.5 || at.right > innerWidth + 0.5 || at.bottom > drawn + 1) faults.push(`${name(control)} leaves the window`);
      const least = innerWidth < 360 && control.closest("[data-payload-key]") ? 39.5 : 43.5;
      if (phone && (at.width < least || at.height < 43.5)) faults.push(`${name(control)} is ${Math.round(at.width)}×${Math.round(at.height)}`);
      const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
      if (!(control as HTMLButtonElement).disabled && hit && !control.contains(hit) && !hit.closest("[role=dialog], [role=menu], .viewer")) faults.push(`${name(control)} is covered by ${name(hit)}`);
      /* One of these takes the message away for good: a touch anywhere in an action, to its very edge, is that action's. */
      if (control.closest("[data-payload-key], [data-delivery-notice-actions]")) for (const x of [at.left + 1, at.left + 4, at.right - 4, at.right - 1]) {
        const under = document.elementFromPoint(x, at.top + at.height / 2);
        if (!control.contains(under)) faults.push(`${name(control)}: a touch ${Math.round(x - at.left)} px from its left edge goes to ${under ? name(under.closest("button") ?? under) : "nothing"}`);
      }
      for (const other of controls) if (other !== control && !other.contains(control) && !control.contains(other)) {
        const b = box(other);
        if (Math.min(at.right, b.right) - Math.max(at.left, b.left) > 0.5 && Math.min(at.bottom, b.bottom) - Math.max(at.top, b.top) > 6.5) faults.push(`${name(control)} lies on ${name(other)}`);
      }
    }
    for (const element of form.querySelectorAll<HTMLElement>("*")) if (shown(element) && element !== field && !element.closest(".sr-only, [data-payload-reason]") && element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible" && element.clientWidth) faults.push(`${name(element)} is cut by ${element.scrollWidth - element.clientWidth} px`);
    for (const element of form.querySelectorAll<HTMLElement>("button, span, p, li")) {
      if (!shown(element) || ![...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim()) && !element.querySelector(":scope > svg")) continue;
      if (element.closest(":disabled, [aria-disabled=true]")) continue;
      const seen = contrast(colour(getComputedStyle(element).color), ground(element));
      if (seen < (element.textContent!.trim() ? 4.5 : 3)) faults.push(`${name(element)} has contrast ${seen.toFixed(2)}`);
    }
    const asked = contrast(colour(getComputedStyle(field, "::placeholder").color), ground(field));
    if (asked < 4.5) faults.push(`the placeholder has contrast ${asked.toFixed(2)}`);
    if (document.documentElement.lang === "uk" || localStorage.getItem("llv_lang") === "uk") for (const element of [...form.querySelectorAll<HTMLElement>("button, span, p")]) {
      const words = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join(" ");
      if (shown(element) && /[A-Za-z]{3,}/.test(words.replace(/Opus|GPT|Astra|Codex|Claude|High|Medium/gi, ""))) faults.push(`English in Ukrainian: ${words}`);
    }
    const style = getComputedStyle(field), line = parseFloat(style.lineHeight), window_ = field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (field.scrollHeight > field.clientHeight + 1 && Math.abs(window_ / line - Math.round(window_ / line)) > 0.05) faults.push(`the field shows ${(window_ / line).toFixed(2)} lines`);
    if (field.value && field.selectionStart === field.value.length && field.scrollTop + field.clientHeight < field.scrollHeight - 1) faults.push(`the draft's end is ${field.scrollHeight - field.clientHeight - field.scrollTop} px below the field`);
    for (const picture of form.querySelectorAll<HTMLImageElement>('[data-testid="attachment-tile"] img')) {
      const at = box(picture), whole = Math.min(at.width / picture.naturalWidth, at.height / picture.naturalHeight), other = Math.max(at.width / picture.naturalWidth, at.height / picture.naturalHeight);
      if (other / whole > 1.06) faults.push(`a waiting picture is out of proportion: ${Math.round(at.width)}×${Math.round(at.height)} of ${picture.naturalWidth}×${picture.naturalHeight}`);
      if (at.left < 0 || at.right > innerWidth || at.top < box(form).top || at.bottom > box(form).bottom) faults.push("a waiting picture is cut");
    }
    const column = feed.closest<HTMLElement>("[data-conversation-body], [data-orchestrator-conversation]"), live = document.querySelector("[data-live-point]");
    return {
      faults, lines: Math.round(window_ / line), feed: Math.round(box(feed).height), form: Math.round(box(form).height), field: Math.round(box(field).top),
      share: column ? Math.round(box(feed).height / box(column).height * 1000) / 1000 : null,
      between: Math.round((phone ? box(form).top : box(form.querySelector(".fld-frame") ?? form).top) - box(feed).bottom),
      over: Math.round(box(form.querySelector(".fld-box") ?? field).top - box(form).top),
      blank: live ? Math.round(box(feed).bottom - box(live).bottom) : 0,
    };
  }, FEED);

  /** An overlay is inside the window, lies above everything, and its words are whole and readable. */
  const overlayFaults = (page: Page, selector: string, keep: string | null) => page.evaluate(([own, trigger]) => {
    const faults: string[] = [];
    const overlay = [...document.querySelectorAll<HTMLElement>(own!)].filter((node) => node.checkVisibility() && node.getBoundingClientRect().height > 0).at(-1);
    if (!overlay) return [`${own} did not open`];
    const at = overlay.getBoundingClientRect();
    if (at.left < -0.5 || at.top < -0.5 || at.right > innerWidth + 0.5 || at.bottom > innerHeight + 0.5) faults.push(`${own} leaves the window: ${JSON.stringify(at)}`);
    for (const [x, y] of [[0.5, 0.5], [0.1, 0.12], [0.9, 0.12], [0.1, 0.9], [0.9, 0.9]] as const) {
      const hit = document.elementFromPoint(at.left + at.width * x, at.top + at.height * y);
      if (!hit || !overlay.contains(hit)) faults.push(`${own} is covered at ${x},${y} by ${hit?.className ?? "nothing"}`);
    }
    for (const part of overlay.querySelectorAll<HTMLElement>("*")) if (part.childElementCount === 0 && part.clientWidth && part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).overflowX !== "visible") faults.push(`${own}: "${part.textContent}" is cut`);
    if (innerWidth < 768) for (const button of overlay.querySelectorAll<HTMLElement>("button, a")) { const b = button.getBoundingClientRect(); if (b.width && (b.height < 43.5 || b.width < 43.5)) faults.push(`${own}: "${button.getAttribute("aria-label") ?? button.textContent}" is ${Math.round(b.width)}×${Math.round(b.height)}`); }
    const owner = trigger ? document.querySelector(trigger)?.getBoundingClientRect() : null;
    if (owner && innerWidth >= 768 && Math.min(owner.right, at.right) - Math.max(owner.left, at.left) > 0.5 && Math.min(owner.bottom, at.bottom) - Math.max(owner.top, at.top) > 0.5) faults.push(`${own} lies on what opened it`);
    return faults;
  }, [selector, keep] as const);

  /** Whether anything moved in any frame painted while `act` ran: the feed's rows, its end, the field's top. */
  const still = async (page: Page, act: () => Promise<void>) => {
    await page.evaluate((selector) => {
      const read = () => {
        const feed = document.querySelector<HTMLElement>(selector)!, row = [...feed.querySelectorAll<HTMLElement>("[data-row-key]")].at(-1)!;
        return [feed.getBoundingClientRect().bottom, row.getBoundingClientRect().bottom, document.querySelector(".fld-form textarea")!.getBoundingClientRect().top, document.querySelector(".fld-tools")!.getBoundingClientRect().top, window.scrollY];
      };
      const first = read();
      const watch = { on: true, moved: 0 };
      Object.assign(window, { stillWatch: watch });
      const tick = () => { read().forEach((value, at) => { watch.moved = Math.max(watch.moved, Math.abs(value - first[at]!)); }); if (watch.on) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }, FEED);
    await act();
    await rest(page);
    return page.evaluate(() => { const watch = (window as unknown as { stillWatch: { on: boolean; moved: number } }).stillWatch; watch.on = false; return Math.round(watch.moved * 10) / 10; });
  };
  const openField = async (browser: import("playwright-core").Browser, base: string, size: { width: number; height: number }, look: (typeof FIELD_LOOKS)[number], extra = "") => {
    const opened = await openFixture(browser, `${base}?case=timeline&engine=${look.engine}&scene=work&lang=${look.lang}&surface=${look.surface}${extra}`, size, look.theme, look.lang, "reduce", size.width < 768, 1, NOW);
    await opened.page.locator("[data-live-point]").waitFor();
    await opened.page.locator(".fld-form textarea").waitFor();
    await rest(opened.page);
    return opened;
  };
  const MIC = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];

  for (const size of SIZES) browserTest(`the message field holds in every state at ${size.width}×${size.height}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    const faults: string[] = [];
    const phone = size.width < 768;
    try {
      const readings: Record<string, unknown> = {};
      await Promise.all(FIELD_LOOKS.map(async (look) => {
        const { lang } = look;
        const { context, page, pageErrors } = await openField(browser, served.base, size, look, "&owed=1&voice=1");
        const tag = `${size.width}-${lang}-${look.theme}`;
        const fail = (state: string, found: readonly string[]) => faults.push(...found.map((fault) => `${tag} ${state}: ${fault}`));
        const frame = async (state: string) => {
          await rest(page);
          const { faults: found, ...reading } = await fieldFaults(page);
          fail(state, found);
          readings[`${tag} ${state}`] = reading;
          await page.screenshot({ path: path.join(OUT, `field-${tag}-${state}.png`) });
          return reading;
        };
        const overlay = async (state: string, selector: string, trigger: string | null = null) => {
          await page.waitForTimeout(250);
          fail(state, await overlayFaults(page, selector, trigger));
          await page.screenshot({ path: path.join(OUT, `field-${tag}-${state}.png`) });
        };
        const press = (selector: string) => page.locator(selector).last().click();
        const SHEET = '[role="dialog"][aria-modal="true"]';
        try {
          await page.locator("[data-unconfirmed-counter]").waitFor();
          if (phone) await page.locator("[data-phone-voice-head]").waitFor();
          const quiet = await frame("rest");
          if (phone && quiet.blank > 68) fail("rest", [`${quiet.blank} px of nothing under the last row`]);
          if (quiet.share === null || quiet.share < (phone ? 0.6 : 0.8)) fail("rest", [`the conversation keeps ${quiet.share} of its column`]);
          if (quiet.between > 1 || quiet.over > (phone ? 45 : 1)) fail("rest", [`${quiet.between} px under the feed and ${quiet.over} px over the field`]);

          await press("[data-live-point] button");
          await frame("status");
          await press("[data-live-point] button");

          await press("[data-unconfirmed-counter]");
          await overlay("delivery", phone ? SHEET : "[data-message-menu]", "[data-unconfirmed-indicator]");
          await page.keyboard.press("Escape");

          await press(".fld-model");
          await overlay("model", phone ? SHEET : "[data-runtime-menu], [role=dialog], [role=listbox], [role=menu]", ".fld-model");
          await page.keyboard.press("Escape");
          await page.waitForTimeout(200);

          if (phone) {
            await press("[data-phone-voice-head]");
            await overlay("voice-menu", SHEET);
            await press("[data-phone-voice-hide]");
            await page.locator("[data-phone-voice-head]").waitFor({ state: "detached" });
            await frame("voice-hidden");
            await press("[data-mobile2-open=menu]");
            await overlay("voice-show", SHEET);
            await press("[data-mobile2-menu-row='voice-show']");
            await page.locator("[data-phone-voice-head]").waitFor();
            await frame("voice-restored");
          } else {
            await press("[data-composer-more-actions]");
            await overlay("more", "[role=menu]");
            await page.keyboard.press("Escape");
          }

          /* Pictures: each one whole, opened, removed in the viewer. */
          await page.fill(".fld-form textarea", ABOUT[lang]);
          await sixPictures(page);
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          await page.waitForTimeout(100);
          await frame("pictures");
          await page.locator(".fld-line-of-pictures, [data-testid='attachment-tile'][data-tile='2']").first().click();
          await overlay("viewer", "[data-picture-viewer]");
          await page.keyboard.press("ArrowRight");
          await press("[data-viewer-remove]");
          await overlay("removed", "[data-picture-viewer]");
          await press(".viewer-close");
          if (await page.locator("[data-testid='attachment-tile']").count() !== 5) fail("removed", ["the picture is still in the field"]);
          await press("[data-clear-all]");
          if (await page.locator(".fld-form textarea").inputValue() !== ABOUT[lang]) fail("cleared", ["the text went with the pictures"]);
          await page.fill(".fld-form textarea", "");
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

          /* A reader further up is told how much came. */
          await page.evaluate((selector) => {
            const scroller = document.querySelector(selector)!;
            scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
            scroller.scrollTop = 200;
          }, FEED);
          await page.waitForTimeout(400);
          await page.evaluate(() => (window as unknown as { timeline: { arrive(kind: string): void } }).timeline.arrive("say"));
          await page.locator("[data-feed-jump-pill]").waitFor();
          await frame("new");
          fail("page", pageErrors);
        } catch (error) {
          await page.screenshot({ path: path.join(OUT, `field-${tag}-stopped.png`) });
          fail("stopped", [String(error).slice(0, 400)]);
        } finally { await context.close(); }
      }));
      fs.writeFileSync(path.join(OUT, `field-${size.width}.json`), JSON.stringify(readings, null, 1));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  for (const size of SIZES) browserTest(`a long draft keeps its end in view and moves nothing at ${size.width}×${size.height}`, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch({ ...LAUNCH, args: [...(LAUNCH.args ?? []), ...MIC] });
    const faults: string[] = [];
    const phone = size.width < 768;
    try {
      const readings: Record<string, unknown> = {};
      await Promise.all(FIELD_LOOKS.map(async (look) => {
        const { lang } = look;
        const { context, page, pageErrors } = await openField(browser, served.base, size, look, "&owed=1&voice=1&dictate=1");
        const tag = `${size.width}-${lang}-${look.theme}`;
        const fail = (state: string, found: readonly string[]) => faults.push(...found.map((fault) => `${tag} ${state}: ${fault}`));
        const frame = async (state: string) => {
          await rest(page);
          const { faults: found, ...reading } = await fieldFaults(page);
          fail(state, found);
          readings[`${tag} ${state}`] = reading;
          await page.screenshot({ path: path.join(OUT, `draft-${tag}-${state}.png`) });
          return reading;
        };
        const field = page.locator(".fld-form textarea");
        const paste = (text: string) => field.evaluate((node, words) => { node.focus(); document.execCommand("insertText", false, words); }, text);
        try {
          await field.click();
          if (phone) await keyboard(page, KEYBOARD[size.height]!);
          await rest(page);
          if (phone) await frame("empty");
          const typed = await still(page, async () => { await paste(LONG[lang].slice(0, 60)); await page.keyboard.type(LONG[lang].slice(60, 100).replaceAll("\n", " ")); });
          await field.fill("");
          await field.focus();
          const pasted = phone ? await still(page, () => paste(LONG[lang])) : (await paste(LONG[lang]), 0);
          const medium = await frame("medium");
          if (phone) {
            if (typed > 1 || pasted > 1) fail("medium", [`typing moved the page by ${typed} px, pasting by ${pasted}`]);
            if (medium.lines < (size.width === 390 ? 5 : 3)) fail("medium", [`${medium.lines} lines of the draft`]);
            if (medium.blank > 68) fail("medium", [`${medium.blank} px of nothing under the last row`]);
            if (medium.feed < 88) fail("medium", [`${medium.feed} px of the conversation`]);
            const deleted = await still(page, async () => { for (let at = 0; at < 6; at += 1) await page.keyboard.press("Control+Backspace"); });
            if (deleted > 1) fail("delete", [`deleting moved the page by ${deleted} px`]);
            const grip = page.locator("[data-field-grip]");
            if (await grip.count()) {
              await grip.tap();
              const tall = await frame("tall");
              if (tall.lines <= medium.lines) fail("tall", [`${tall.lines} lines, ${medium.lines} at the lower height`]);
              if (tall.feed < 88) fail("tall", [`${tall.feed} px of the conversation`]);
              if (await field.evaluate((node) => document.activeElement !== node)) fail("tall", ["the grip closed the keyboard"]);
              await grip.tap();
              if ((await frame("medium")).lines !== medium.lines) fail("medium", ["the grip does not come back"]);
              /* Pulled up by the finger, it stays at the height it was left at. */
              const at = (await grip.boundingBox())!;
              await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
              await page.mouse.down();
              for (let by = 10; by <= 90; by += 10) await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2 - by);
              await page.mouse.up();
              if ((await frame("pulled")).lines !== tall.lines) fail("pulled", ["the pull did not leave the field tall"]);
              await grip.tap();
            } else if (size.width === 390) fail("medium", ["no grip"]);
          }
          /* Dictated words join the draft's end and move nothing either. */
          const before = await field.inputValue();
          const mic = page.locator(".fld-form [data-mic-phase]").last();
          const spoken = await still(page, async () => {
            await (phone ? mic.tap() : mic.click());
            await page.waitForTimeout(1_200);
          });
          await frame("dictating");
          const written = await still(page, async () => {
            const stop = page.locator(`.fld-form button[aria-label="${translate(lang, "mic.stopRecognize")}"]`);
            await (phone ? stop.tap() : stop.click());
            await page.waitForFunction((was) => { const now = document.querySelector<HTMLTextAreaElement>(".fld-form textarea")!.value; return now.length > was.length; }, before, { timeout: 8_000 });
          });
          const after = await field.inputValue();
          if (!after.startsWith(before.trimEnd())) fail("dictated", ["the draft lost words"]);
          if (phone && (spoken > 1 || written > 1)) fail("dictated", [`dictating moved the page by ${spoken} and ${written} px`]);
          await frame("dictated");
          if (phone) {
            /* Pictures with the keyboard up. */
            await field.fill(ABOUT[lang]);
            await sixPictures(page);
            await field.focus();
            await page.waitForTimeout(250);
            await frame("pictures");
            await keyboard(page, 0);
          }
          fail("page", pageErrors);
        } catch (error) {
          await page.screenshot({ path: path.join(OUT, `draft-${tag}-stopped.png`) });
          fail("stopped", [String(error).slice(0, 400)]);
        } finally { await context.close(); }
      }));
      fs.writeFileSync(path.join(OUT, `draft-${size.width}.json`), JSON.stringify(readings, null, 1));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  /* ── What the composer says over the field ─────────────────────────── */

  /** Whether everything over the field has a place of its own: nothing covers it, it covers nothing, a line of it is whole
      and stands on one middle, and the room under the last thing is the room between them. Read from drawn boxes and hit tests. */
  const stackFaults = (page: Page) => page.evaluate((selector) => {
    const faults: string[] = [];
    const box = (element: Element) => element.getBoundingClientRect();
    const form = document.querySelector<HTMLElement>(".fld-form")!, field = form.querySelector<HTMLElement>(".fld")!, phone = field.hasAttribute("data-phone"), feed = document.querySelector<HTMLElement>(selector)!;
    const region = form.querySelector<HTMLElement>('[data-testid="composer-accessories"]');
    if (!region) return { faults: ["nothing stands over the field"], lines: 0, seen: [], under: null, between: [], scrolls: false, more: 0, feed: 0 };
    const shown = (element: Element) => box(element).width > 0 && box(element).height > 0 && element.checkVisibility({ visibilityProperty: true });
    const name = (element: Element) => `"${(element.getAttribute("aria-label") ?? element.textContent ?? "").slice(0, 28)}"`;
    /* What is left of an element after every list that scrolls it. */
    const drawn = (element: Element) => {
      const at = box(element); let { left, right, top, bottom } = at;
      for (let up = element.parentElement; up && up !== form; up = up.parentElement) if (getComputedStyle(up).overflowY !== "visible") { const b = box(up), frame = getComputedStyle(up); left = Math.max(left, b.left); right = Math.min(right, b.right); top = Math.max(top, b.top + parseFloat(frame.borderTopWidth)); bottom = Math.min(bottom, b.bottom - parseFloat(frame.borderBottomWidth)); }
      return { left, right, top, bottom };
    };
    const top = phone ? box(field).top : box(field.querySelector(".fld-frame")!).top;
    /* The things that stand over one another: notices and cards by themselves, anything else as the region has it. */
    const lines = [...region.querySelectorAll<HTMLElement>("[data-payload-key], [data-delivery-echo], [data-receipt-line], [data-testid=native-queue-row]")].filter(shown);
    const things = [...region.querySelectorAll<HTMLElement>('[data-payload-key], [data-payload-incomplete], [data-delivery-echo], [data-runtime-switch-hold], [data-testid="native-queue-panel"], [data-runtime-receipt-stack]')].filter((thing) => shown(thing) && drawn(thing).bottom - drawn(thing).top > 1);
    for (const [index, thing] of things.entries()) {
      const at = drawn(thing);
      if (at.bottom > top + 0.5) faults.push(`${name(thing)} runs ${(at.bottom - top).toFixed(1)} px under the field`);
      if (at.top < box(feed).bottom - 0.5) faults.push(`${name(thing)} lies ${(box(feed).bottom - at.top).toFixed(1)} px over the feed`);
      if (index && at.top < drawn(things[index - 1]!).bottom - 0.5) faults.push(`${name(thing)} lies on ${name(things[index - 1]!)}`);
    }
    for (const part of [...region.querySelectorAll<HTMLElement>("button, summary, [data-payload-reason] > :not(.sr-only)")].filter(shown)) {
      const at = drawn(part);
      if (at.right - at.left < 4 || at.bottom - at.top < 4) continue;
      for (const y of [at.top + 1.5, (at.top + at.bottom) / 2, at.bottom - 1.5]) {
        const hit = document.elementFromPoint((at.left + at.right) / 2, y);
        if (!hit || !region.contains(hit)) faults.push(`${name(part)} is covered ${(y - at.top).toFixed(1)} px down by ${(hit as HTMLElement | null)?.className || hit?.tagName}`);
      }
    }
    for (const line of lines) {
      const at = box(line), seen = drawn(line);
      /* Its words and its signs are whole or out of sight. */
      for (const part of line.querySelectorAll("[data-payload-reason], [data-receipt-message], [data-testid=native-queue-row-status], p, button:not([data-payload-key] *, [data-receipt-dismiss]), svg")) {
        const all = box(part), left = Math.min(all.bottom, seen.bottom) - Math.max(all.top, seen.top);
        if (shown(part) && left > 0.5 && left < all.height - 0.5) faults.push(`${name(line)}: a part of it is cut to ${left.toFixed(1)} of ${all.height.toFixed(1)} px`);
      }
      const words = line.querySelector<HTMLElement>("[data-receipt-message]");
      if (words && box(words).width < 40) faults.push(`${name(line)} has ${box(words).width.toFixed(0)} px for its words`);
      for (const button of line.querySelectorAll<HTMLElement>("button")) if (shown(button) && button.textContent!.trim() && !button.querySelector(".sr-only") && box(button).height > (phone ? 46 : 28)) faults.push(`${name(button)} is ${box(button).height.toFixed(0)} px high`);
      if (!line.matches("[data-payload-key], [data-delivery-echo]")) continue;
      const middle = (at.top + at.bottom) / 2;
      for (const part of [line.querySelector(":scope > svg"), line.querySelector("[data-payload-reason]"), ...line.querySelectorAll("button > svg")]) if (part && shown(part) && Math.abs((box(part).top + box(part).bottom) / 2 - middle) > 1) faults.push(`${name(line)}: a part of it stands ${((box(part).top + box(part).bottom) / 2 - middle).toFixed(1)} px off its middle`);
    }
    const whole = (element: Element) => drawn(element).bottom - drawn(element).top > box(element).height - 0.5;
    /* A card, a header and a sentence too are whole or out of sight, their words with room for the tails of their letters. */
    for (const part of region.querySelectorAll<HTMLElement>("[data-runtime-switch-hold] :is(p, button), summary, summary button, header, [data-testid=native-queue-notice], [data-payload-excerpt], [data-payload-reason] > [role=status]")) {
      const all = box(part), seen = drawn(part), left = seen.bottom - seen.top;
      if (shown(part) && left > 0.5 && left < all.height - 0.5) faults.push(`${name(part)} is cut to ${left.toFixed(1)} of ${all.height.toFixed(1)} px`);
    }
    for (const text of region.querySelectorAll<HTMLElement>(".truncate:not(.sr-only)")) if (shown(text) && text.clientHeight < parseFloat(getComputedStyle(text).fontSize) * 1.25) faults.push(`${name(text)} has ${text.clientHeight} px for its letters`);
    /* The field stands at the bottom of its conversation, whose own box nothing has scrolled. */
    for (let up = form.parentElement; up; up = up.parentElement) if (up.scrollTop && getComputedStyle(up).overflowY === "hidden") faults.push(`the conversation's box is scrolled by ${up.scrollTop} px`);
    /* A frame is closed on both sides. */
    for (const frame of region.querySelectorAll("[data-runtime-receipt-stack], [data-testid=native-queue-panel]")) if (shown(frame) && drawn(frame).bottom > drawn(frame).top && !whole(frame)) faults.push(`the frame of ${name(frame)} is open: ${(drawn(frame).bottom - drawn(frame).top).toFixed(1)} of ${box(frame).height.toFixed(1)} px`);
    /* Where a list has more, a soft edge says so, drawn on its very edge. */
    if (region.scrollHeight > region.clientHeight + 1) faults.push(`the room over the field hides ${region.scrollHeight - region.clientHeight} px of itself`);
    const lists = [...region.querySelectorAll<HTMLElement>("[data-testid=composer-receipts], [data-testid=native-queue-panel], [data-testid=native-queue-rows]")].filter((list) => shown(list) && getComputedStyle(list).overflowY !== "visible");
    for (const list of lists) for (const [side, more, edge] of [["above", list.scrollTop > 1, "::before"], ["below", list.scrollTop + list.clientHeight < list.scrollHeight - 1, "::after"]] as const) {
      const style = getComputedStyle(list, edge), marked = style.content !== "none" && style.position === "sticky" && style.backgroundImage !== "none";
      if (marked !== more) faults.push(`${name(list)} ${more ? "has more" : "has nothing"} ${side} and ${marked ? "says so" : "does not say so"}`);
    }
    if (phone) {
      for (const line of region.querySelectorAll<HTMLElement>("[data-payload-key]")) {
        const state = line.querySelector<HTMLElement>("[data-payload-reason] > [role=status]")!, words = line.querySelector<HTMLElement>("[data-payload-excerpt]")!, reason = box(state.parentElement!);
        if (state.scrollWidth > state.clientWidth + 1 || box(state).right > reason.right + 0.5 || box(state).height > 29) faults.push(`the state of ${name(line)} is cut`);
        if (box(words).top < box(state).bottom - 0.5 || box(words).width < 100 || box(words).height > 15) faults.push(`${name(line)} does not say which message it is about`);
      }
      for (const button of region.querySelectorAll<HTMLElement>("[data-testid=native-queue-panel] button")) if (shown(button) && (box(button).width < 43.5 || box(button).height < 43.5)) faults.push(`${name(button)} is ${Math.round(box(button).width)}×${Math.round(box(button).height)}`);
    }
    /* The opened list begins at one left edge, wherever its message has lines of its own. */
    const first = region.querySelector<HTMLElement>("[data-runtime-receipt-stack][open] [data-receipt-line]");
    if (first && box(first).width < 540) {
      const edges = [first.querySelector("[data-receipt-message]")!, first.querySelector("[data-receipt-status]")!, first.querySelector("[data-operation] > button")!].map((part) => box(part).left);
      if (Math.max(...edges) - Math.min(...edges) > 0.5) faults.push(`the opened list's message starts at ${edges.map((edge) => edge.toFixed(1)).join(", ")}`);
    }
    const seen = things.map((thing) => thing.matches("[data-runtime-receipt-stack]") && first && [first, ...first.querySelectorAll("[data-receipt-message], [data-receipt-status], button")].every(whole) ? "list" : name(thing));
    const round = (value: number) => Math.round(value * 10) / 10;
    return { faults, seen, more: lists.filter((list) => list.matches("[data-lines]")).length, lines: lines.filter((line) => line.matches("[data-payload-key]")).length, under: things.length ? round(top - drawn(things.at(-1)!).bottom) : null,
      between: things.slice(1).map((thing, index) => round(drawn(thing).top - drawn(things[index]!).bottom)),
      scrolls: region.scrollHeight > region.clientHeight + 1, feed: Math.round(box(feed).height) };
  }, FEED);

  const NOTICE_SURFACES = [
    { name: "window", width: 1440, height: 900, extra: "&surface=pane", keyboard: 0 }, { name: "seat", width: 1440, height: 900, extra: "&surface=orchestrator", keyboard: 0 },
    { name: "column", width: 1440, height: 900, extra: "&surface=pane&column=1", keyboard: 0 }, { name: "short column", width: 1440, height: 640, extra: "&surface=pane&column=1", keyboard: 0 },
    { name: "phone", width: 390, height: 844, extra: "&surface=pane", keyboard: 0 }, { name: "phone with its keyboard", width: 390, height: 844, extra: "&surface=pane", keyboard: 336 },
    { name: "seat on the phone", width: 390, height: 844, extra: "&surface=orchestrator", keyboard: 336 }, { name: "small phone", width: 320, height: 568, extra: "&surface=pane", keyboard: 0 },
  ] as const;
  /* One line, a long one beside the counts, three, six, three beside the feed's own states, the opened list of undelivered
     messages, a message held for its account, and Codex's queue; the last three beside three notices as well. */
  const NOTICES = [
    { name: "one", extra: "&notices=one", lines: 1 }, { name: "long-counts", extra: "&notices=long&owed=1", lines: 1 }, { name: "three", extra: "&notices=three", lines: 3 }, { name: "six", extra: "&notices=six", lines: 6 },
    { name: "three-states-counts", extra: "&notices=three&states=1&owed=1&failed=1", lines: 3 }, { name: "list", extra: "&notices=one&states=1&owed=1&failed=1", lines: 1, open: true },
    { name: "held", extra: "&notices=one&hold=1", lines: 1 }, { name: "queue", extra: "&notices=one&queue=1", lines: 1, engine: "codex" },
    { name: "all-list", extra: "&notices=three&states=1&owed=1&failed=1", lines: 3, open: true }, { name: "held-three", extra: "&notices=three&hold=1&owed=1", lines: 3 },
    { name: "all-queue", extra: "&notices=three&states=1&owed=1&failed=1&queue=1", lines: 3, engine: "codex" },
  ] as const;
  for (const engineName of ENGINES) for (const surface of NOTICE_SURFACES) browserTest(`what was not delivered has its own place over the field in the ${surface.name} in ${engineName}`, async () => {
    const out = path.join(OUT, "..", engineName === "webkit" ? "undelivered-webkit" : "undelivered"), phone = surface.width < 768;
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-undelivered-")), FIXTURE);
    const browser = await launchEngine(engineName);
    const requestedPhase = process.env.LLV_EVIDENCE_PHASE;
    const phase = requestedPhase === "before" || requestedPhase === "after" ? requestedPhase : undefined;
    const faults: string[] = [], readings: Record<string, unknown> = {}, place = surface.name.replaceAll(" ", "-");
    try {
      await sideBySide(engineName, LOOKS.flatMap(([lang, theme]) => NOTICES.map((notice) => ({ lang, theme, notice }))), async ({ lang, theme, notice }) => {
        const at = `${place}-${notice.name}-${lang}-${theme}`;
        const compare = notice.name === "one" && lang === "uk" && engineName === "chromium";
        if (phase === "before" && !compare) return;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=${"engine" in notice ? notice.engine : "claude"}&scene=done&lang=${lang}${surface.extra}${notice.extra}${engineName === "webkit" ? "&memory=1" : ""}`,
          { width: surface.width, height: surface.height }, theme, lang, "reduce", phone, 1, NOW);
        try {
          await page.locator('[data-testid="composer-payload-recovery"]').waitFor({ timeout: 15_000 });
          if ("open" in notice) await page.locator("[data-receipts-chip]").click();
          if (surface.keyboard) { await page.locator(".fld-form textarea").tap(); await keyboard(page, surface.keyboard); }
          if ("engine" in notice) await page.locator('[data-testid="native-queue-row"]').first().waitFor({ timeout: 15_000 });
          if (notice.extra.includes("states")) await page.locator('[data-outbox-entry="row-2"]').waitFor({ timeout: 15_000 });
          await page.waitForTimeout(300);
          await rest(page);
          // Compare the same physical edges even on builds without an accessories region.
          if (compare && phase) {
            const { gap, clip } = await page.evaluate(() => {
              const field = document.querySelector(".fld-form .fld")!;
              const border = field.hasAttribute("data-phone") ? field : field.querySelector(".fld-frame")!;
              const notice = document.querySelector("[data-payload-key]")!.getBoundingClientRect();
              // Keep the full viewport width and leave the conversation and its identities out.
              const y = Math.max(0, Math.floor(notice.top) - 10);
              return { gap: border.getBoundingClientRect().top - notice.bottom,
                clip: { x: 0, y, width: innerWidth, height: innerHeight - y } };
            });
            await page.screenshot({ path: path.join(out, `${phase}-${at}.png`), clip });
            readings[`${at}-gap`] = gap;
            if (phase === "before") { faults.push(...pageErrors); return; }
            if (gap < 5.5) faults.push(`${at}: only ${gap}px above the border`);
          }
          const reading = await stackFaults(page), field = "open" in notice || "engine" in notice ? { faults: [] } : await fieldFaults(page), people = await senderFaults(page, false, true);
          readings[at] = reading;
          if (!phase) await page.screenshot({ path: path.join(out, `${at}.png`) });
          faults.push(...[...reading.faults, ...field.faults.filter((fault) => !notice.name.startsWith("held") || !fault.startsWith("English")), ...people.faults.filter((fault) => !fault.endsWith("no name")), ...pageErrors].map((fault) => `${at}: ${fault}`));
          /* On the phone a notice is as high as a finger and needs no room before the next one. */
          if (reading.under !== 6 || reading.between.some((gap) => gap !== 6 && !(phone && gap === 0))) faults.push(`${at}: ${reading.between.join(", ")} px between and ${reading.under} px under`);
          if (reading.lines !== notice.lines) faults.push(`${at}: ${reading.lines} lines`);
          if ("open" in notice && !reading.seen.includes("list")) faults.push(`${at}: the opened list hides its first message or its controls; in sight: ${reading.seen.join(", ")}`);
          /* Scrolled by hand from end to end, it rests on whole lines everywhere and comes to everything it holds. */
          if (reading.more) {
            const met = new Set<string>(), all = await page.locator('[data-testid="composer-accessories"]').evaluate((region) => region.querySelectorAll("[data-payload-key], [data-runtime-switch-hold], [data-testid=native-queue-row]").length);
            const scroll = (how: "top" | "on") => page.evaluate((how) => {
              const lists = [...document.querySelectorAll<HTMLElement>("[data-lines]")];
              for (const list of lists) list.scrollTop = how === "top" ? 0 : list.scrollTop + list.clientHeight * 0.7;
              return lists.some((list) => list.scrollTop + list.clientHeight < list.scrollHeight - 1);
            }, how);
            let more = await scroll("top");
            for (let step = 0; step < 14; step += 1) {
              await page.waitForTimeout(260);
              await rest(page);
              const stop = await stackFaults(page);
              faults.push(...stop.faults.map((fault) => `${at} scrolled ${step}: ${fault}`));
              for (const key of await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-payload-key], [data-runtime-switch-hold] button, [data-testid=native-queue-row] p")].filter((line) => { const at = line.getBoundingClientRect(); let { top, bottom } = at; for (let up = line.parentElement; up; up = up.parentElement) if (up.closest(".fld-form") && getComputedStyle(up).overflowY !== "visible") { const b = up.getBoundingClientRect(); top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); } return bottom - top > at.height - 0.5; }).map((line) => (line.closest("[data-payload-key], [data-runtime-switch-hold], [data-testid=native-queue-row]") as HTMLElement).getAttribute("data-payload-key") ?? line.closest("[data-entry]")?.getAttribute("data-entry") ?? "held"))) met.add(key);
              if (!more) break;
              if (!phase && step === 1 && ["all-list", "held-three", "all-queue"].includes(notice.name)) await page.screenshot({ path: path.join(out, `${at}-scrolled.png`) });
              more = await scroll("on");
            }
            if (met.size !== all) faults.push(`${at}: scrolling met ${met.size} of ${all}`);
          }
        } catch (error) { faults.push(`${at} stopped: ${String(error).slice(0, 300)}`); } finally { await context.close(); }
      });
    } finally { fs.writeFileSync(path.join(out, `readings-${place}.json`), JSON.stringify(readings, null, 1)); await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 300_000);

  for (const engineName of ENGINES) browserTest(`a tap at either edge of Retry sends the message again under its own key in ${engineName}`, async () => {
    const out = path.join(OUT, "..", engineName === "webkit" ? "undelivered-webkit" : "undelivered");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-undelivered-")), FIXTURE);
    const browser = await launchEngine(engineName);
    const faults: string[] = [];
    try {
      await sideBySide(engineName, NOTICE_SURFACES.filter(({ name }) => ["phone", "small phone"].includes(name)).flatMap((surface) => (["left", "right"] as const).flatMap((edge) => LOOKS.map(([lang, theme]) => ({ surface, edge, lang, theme })))), async ({ surface, edge, lang, theme }) => {
        const at = `${surface.name.replaceAll(" ", "-")}-retried-${edge}-${lang}-${theme}`;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=claude&scene=done&lang=${lang}${surface.extra}&notices=one${engineName === "webkit" ? "&memory=1" : ""}`,
          { width: surface.width, height: surface.height }, theme, lang, "reduce", true, 1, NOW);
        try {
          await page.locator("[data-payload-retry]").waitFor({ timeout: 15_000 });
          await rest(page);
          const button = (await page.locator("[data-payload-retry]").boundingBox())!;
          await page.touchscreen.tap(edge === "left" ? button.x + 2 : button.x + button.width - 2, button.y + button.height / 2);
          await page.locator("[data-outbox-entry]").waitFor({ timeout: 5_000 }).catch(() => undefined);
          await rest(page);
          const rows = await page.locator("[data-outbox-entry]").evaluateAll((all) => all.map((row) => row.getAttribute("data-outbox-entry")));
          await page.screenshot({ path: path.join(out, `${at}.png`) });
          if (rows.join() !== "notice-refused") faults.push(`${at}: the feed has ${JSON.stringify(rows)} after the tap`);
          faults.push(...pageErrors.map((fault) => `${at}: ${fault}`));
        } catch (error) { faults.push(`${at} stopped: ${String(error).slice(0, 300)}`); } finally { await context.close(); }
      });
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  for (const engineName of ENGINES) browserTest(`a message on its way stands in the feed and nowhere else in ${engineName}`, async () => {
    const out = path.join(OUT, "..", engineName === "webkit" ? "undelivered-webkit" : "undelivered");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-undelivered-")), FIXTURE);
    const browser = await launchEngine(engineName);
    const faults: string[] = [];
    try {
      await sideBySide(engineName, NOTICE_SURFACES.filter(({ name }) => ["window", "column", "phone"].includes(name)).flatMap((surface) => LOOKS.map(([lang, theme]) => ({ surface, lang, theme }))), async ({ surface, lang, theme }) => {
        const at = `${surface.name}-sent-${lang}-${theme}`, words = lang === "uk" ? "Ну що там?" : "How is it going?", phone = surface.width < 768;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=timeline&engine=claude&scene=done&lang=${lang}${surface.extra}&slow=1${engineName === "webkit" ? "&memory=1" : ""}`,
          { width: surface.width, height: surface.height }, theme, lang, "reduce", phone, 1, NOW);
        try {
          await page.locator("[data-payload-incomplete]").waitFor({ timeout: 15_000 });
          await page.locator(".fld-form textarea").fill(words);
          await page.locator('.fld [data-composer-send], .fld button[type="submit"]').first().click();
          await page.locator("[data-outbox-entry]").waitFor({ timeout: 5_000 });
          await rest(page);
          const read = await page.evaluate(() => ({ field: document.querySelector<HTMLTextAreaElement>(".fld-form textarea")!.value, row: document.querySelector("[data-outbox-entry]")!.textContent, state: document.querySelector("[data-outbox-entry]")!.getAttribute("data-outbox-state") }));
          await page.screenshot({ path: path.join(out, `${at}.png`) });
          if (read.field) faults.push(`${at}: the field still says "${read.field}"`);
          if (!read.row?.includes(words) || !["queued", "delivering"].includes(read.state ?? "")) faults.push(`${at}: the feed has ${JSON.stringify(read)}`);
          faults.push(...[...(await stackFaults(page)).faults, ...pageErrors].map((fault) => `${at}: ${fault}`));
        } catch (error) { faults.push(`${at} stopped: ${String(error).slice(0, 300)}`); } finally { await context.close(); }
      });
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 240_000);

  browserTest("a refused message keeps its text and is sent again, a failed dictation leaves the draft", async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const served = await serveEvidenceFixture(fs.mkdtempSync(path.join(os.tmpdir(), "llv-timeline-")), FIXTURE);
    const browser = await chromium.launch({ ...LAUNCH, args: [...(LAUNCH.args ?? []), ...MIC] });
    const faults: string[] = [];
    try {
      await Promise.all([SIZES[0]!, SIZES[1]!].flatMap((size, at) => (["refused", "undictated"] as const).map(async (state) => {
        const look = FIELD_LOOKS[at]!, phone = size.width < 768, words = ABOUT[look.lang];
        const { context, page, pageErrors } = await openField(browser, served.base, size, look, state === "refused" ? "&refuse=1" : "&dictate=fail");
        const press = async (selector: string) => { const control = page.locator(selector).last(); await (phone ? control.tap() : control.click()); };
        try {
          await page.fill(".fld-form textarea", words);
          if (state === "refused") {
            await press(".fld-send");
            /* The words stand whole in their own message, which offers them again. */
            const message = page.locator(".tl-own", { hasText: words }).last();
            const sign = message.locator("[data-operator-delivery]:not([data-operator-delivery=confirmed]) > button");
            await sign.waitFor({ timeout: 8_000 });
            await page.waitForTimeout(400);
            const { faults: found } = await fieldFaults(page);
            faults.push(...found.map((fault) => `${size.width} ${state}: ${fault}`));
            await page.screenshot({ path: path.join(OUT, `field-${size.width}-${look.lang}-${look.theme}-refused.png`) });
            await (phone ? sign.tap() : sign.click());
            const again = page.locator("[data-outbox-retry], [data-outbox-operation-retry]").last();
            await again.waitFor({ timeout: 4_000 });
            if (await again.isDisabled()) faults.push(`${size.width} refused: the message cannot be sent again`);
            faults.push(...pageErrors.map((fault) => `${size.width} ${state}: ${fault}`));
            return;
          } else {
            await press(".fld-form [data-mic-phase]");
            await page.waitForTimeout(1_200);
            await press(`.fld-form button[aria-label="${translate(look.lang, "mic.stopRecognize")}"]`);
            await page.locator(".fld-lines, [data-dictation-recovery]").first().waitFor({ timeout: 8_000 });
          }
          await page.waitForTimeout(400);
          const kept = await page.locator(".fld-form textarea").inputValue();
          if (kept !== words) faults.push(`${size.width} ${state}: the field holds ${JSON.stringify(kept)}`);
          const { faults: found } = await fieldFaults(page);
          faults.push(...[...found, ...pageErrors].map((fault) => `${size.width} ${state}: ${fault}`));
        } catch (error) {
          faults.push(`${size.width} ${state} stopped: ${String(error).slice(0, 300)}`);
        } finally {
          await page.screenshot({ path: path.join(OUT, `field-${size.width}-${look.lang}-${look.theme}-${state === "refused" ? "refused-menu" : state}.png`) });
          await context.close();
        }
      })));
    } finally { await browser.close(); served.stop(); }
    expect(faults).toEqual([]);
  }, 120_000);
});

/* The figures of an agent's answer (docs/investigations/intelligent-ui.md;
   docs/design/intelligent-ui/README.md): the eight examples, written by real
   Claude and Codex turns, as blocks of the text and as calls of `show_visual`,
   and their accompanying states in the production conversation pane, with the
   safety, budget, loading and reader's-place measurements. The fixture and what
   each case does are in src/components/feed/visual/evidence/. The frames,
   named `visual-*`, and `visual-measurements.json` stand beside the timeline's
   own frames. LLV_VISUAL_FRAMES=06-390,12- renders only the frames whose file
   name contains one of the terms. */
describe("figures in the feed", () => {
  const visualTest = browserCase(process.env.LLV_CONVERSATION_BROWSER_TEST === "1" && process.env.LLV_INTELLIGENT_UI === "1");
  const out = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), "timeline");
  const only = (process.env.LLV_VISUAL_FRAMES ?? "").split(",").map((term) => term.trim()).filter(Boolean);
  const wanted = (name: string) => !only.length || only.some((term) => name.includes(term));
  const record = (name: string, value: unknown) => {
    const file = path.join(out, "visual-measurements.json");
    const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
    all[only.length ? `${name}:${only.join(",")}` : name] = value;
    fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n");
  };
  type Driver = typeof import("@/components/feed/visual/evidence/driver");
  /* `sharedThread` turns off Chrome's own process for sandboxed frames, so the
     render frame shares the page's thread and the page's CPU throttle reaches it. */
  const run = async (name: string, body: (driver: Driver, browser: Browser, server: VisualEvidenceServer) => Promise<{ failures: string[] }>, sharedThread = false) => {
    const driver = await import("@/components/feed/visual/evidence/driver");
    fs.mkdirSync(out, { recursive: true });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-visual-"));
    const server = await driver.serveVisualEvidence(directory);
    const sockets = ownedBrowserSocketEnvironment();
    const browser = await chromium.launch({ ...LAUNCH, env: sockets.env,
      ...(sharedThread ? { args: [...(LAUNCH.args ?? []), "--disable-features=IsolateSandboxedIframes"] } : {}) });
    try {
      const { failures, ...read } = await body(driver, browser, server);
      record(name, read);
      driver.writeFrameIndex(out);
      expect(failures).toEqual([]);
      return read;
    } finally { await browser.close(); sockets.close(); server.stop(); fs.rmSync(directory, { recursive: true, force: true }); }
  };

  visualTest("frames: eight examples by text and by tool, live and reloaded, and six states, at 320, 390, 768 and 1440, light and dark, uk and en", async () => {
    const read = await run("frames", (driver, browser, server) => driver.captureFrames(browser, server, out, wanted)) as { frames: { variant: number; width: number; theme: string; lang: string; file: string }[] };
    /* Each example has its frame by each way, live and reloaded, in every look. */
    if (!only.length) {
      const files = new Set(read.frames.map((frame) => frame.file));
      for (let example = 1; example <= 8; example++) for (const way of ["", "-tool"]) for (const width of [320, 390, 768, 1440]) for (const theme of ["light", "dark"]) for (const lang of ["uk", "en"]) for (const phase of ["", "-live"]) {
        expect(files).toContain(`visual-0${example}${way}-${width}-${theme}-${lang}${phase}.png`);
      }
    }
  }, 2_400_000);

  visualTest("interactions: tooltips, hidden series, table view, sorting with the first column pinned, show as text, a wide diagram scrolled and expanded", async () => {
    await run("interactions", (driver, browser, server) => driver.captureInteractions(browser, server, out, wanted));
  }, 1_800_000);

  visualTest("real turns: each engine's answers in both languages streamed live, then reloaded, with the same components", async () => {
    await run("realLive", (driver, browser, server) => driver.measureRealLive(browser, server, out, wanted));
  }, 1_800_000);

  visualTest("a figure that comes late or grows moves no word being read, and the diagram library waits for a diagram", async () => {
    await run("readersPlace", (driver, browser, server) => driver.measureReadersPlace(browser, server));
    await run("loading", (driver, browser, server) => driver.measureLoading(browser, server));
  }, 900_000);

  visualTest("safety: hostile diagrams, the host document, asset and diagram-derived requests, structural limits, types off the allow-list", async () => {
    await run("safety", (driver, browser, server) => driver.measureSafety(browser, server, out));
  }, 900_000);

  visualTest("budget at 390 px, frame on the page's thread: limit-size diagrams at 4x throttle, expiry and the draw control", async () => {
    await run("budget", (driver, browser, server) => driver.measureBudget(browser, server, out, wanted), true);
  }, 1_800_000);

  visualTest("default browser at 390 px: where the layout runs, and twelve diagrams reopened", async () => {
    await run("defaultBrowser", (driver, browser, server) => driver.measureDefaultBrowser(browser, server));
  }, 900_000);
});

describe("messages held for a busy conversation", () => {
  browserTest("author access refusal and removal at desktop and phone width", async () => {
    const out = path.resolve(".artifacts/held-author");
    fs.mkdirSync(out, { recursive: true });
    const served = await serveEvidenceFixture(out, FIXTURE);
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const engine of ["codex", "claude"]) for (const width of [1440, 390])
        for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
        const claude = engine === "claude";
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=${claude ? "held-claude" : "held-author"}&lang=${lang}`,
          { width, height: width === 390 ? 844 : 900 }, theme, lang, "reduce", width === 390);
        try {
          if (claude) await page.locator("[data-receipts-chip]").click();
          const refusal = page.locator(claude ? '[data-operation="refused"] [data-receipt-status]' : '[data-entry="refused"] [data-testid="native-queue-row-status"]');
          const remove = page.locator(claude ? '[data-operation="waiting"] [data-receipt-discard]' : '[data-entry="waiting"] [data-testid="native-queue-delete"]');
          await remove.waitFor();
          await page.evaluate(() => document.fonts.ready);
          expect(await refusal.innerText()).toContain(translate(lang, "receipt.human.authorAccessLost"));
          expect(await remove.innerText()).toBe(translate(lang, claude ? "runtime.receipt.discard" : "queue.delete"));
          if (claude) {
            expect(await page.locator('[data-operation="peer"] [data-receipt-status]').isVisible()).toBe(true);
            expect(await page.locator("[data-receipt-discard]").count()).toBe(1);
          } else expect(await page.locator('[data-entry="refused"] button').count()).toBe(0);
          const visible = (item: typeof remove) => item.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const parent = element.closest("ul, details")!.getBoundingClientRect();
            const header = element.closest("details")?.querySelector("summary")?.getBoundingClientRect();
            return rect.top >= (header?.bottom ?? parent.top) && rect.bottom <= parent.bottom && rect.left >= 0 && rect.right <= innerWidth;
          });
          const frame = `${engine}-${width}-${lang}-${theme}`;
          expect(await visible(refusal)).toBe(true);
          expect(await refusal.evaluate(el => [el, ...el.querySelectorAll("*")].every(child => child.scrollWidth <= child.clientWidth + 1))).toBe(true);
          if (claude && width === 390) {
            await page.screenshot({ path: path.join(out, `${frame}-reason.png`) });
            await remove.evaluate(async element => {
              const list = element.closest("details")!;
              list.scrollTop = list.scrollHeight;
              // Let the composer remeasure the list after scrolling.
              await new Promise(requestAnimationFrame);
              await new Promise(requestAnimationFrame);
            });
          }
          expect(await visible(remove)).toBe(true);
          if (claude) expect(await visible(page.locator('[data-operation="peer"] [data-receipt-status]'))).toBe(true);
          await page.screenshot({ path: path.join(out, `${frame}.png`) });
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); served.stop(); }
  }, 180_000);
});

browserTest("compacted delivery returns to its send time and only the unknown message stays counted", async () => {
  const out = path.join(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "delivery-history");
  fs.mkdirSync(out, { recursive: true });
  const served = await serveEvidenceFixture(path.join(process.env.TMPDIR ?? os.tmpdir(), "delivery-history"), FIXTURE);
  const browser = await chromium.launch(LAUNCH);
  const readings = [];
  try {
    for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
      const { page, context, pageErrors } = await openFixture(browser,
        `${served.base}?case=restart-delivery&frame=bounded&state=compacted&lang=uk`,
        { width, height: 844 }, theme, "uk", "reduce", width === 390, 1, new Date("2026-12-26T08:22:35Z"));
      try {
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await page.locator("[data-unconfirmed-message]").first().waitFor({ timeout: 5000 });
          await page.locator("[data-operator-delivery=confirmed]").first().waitFor({ state: "attached", timeout: 5000 });
          await page.locator('[data-unconfirmed-counter="1"]').waitFor({ state: "attached", timeout: 5000 });
          await page.evaluate(() => document.fonts.ready);
          const reading = await page.evaluate(() => {
            const text = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!.innerText;
            const positions = ["Перевір, чи", "Додаю до звіту", "Додай посилання", "Перевірив.", "Оновив"].map(s => text.indexOf(s));
            return { ordered: positions.every((n, i) => n >= 0 && (!i || n > positions[i - 1]!)),
              confirmed: document.querySelectorAll("[data-operator-delivery=confirmed]").length,
              count: document.querySelector("[data-unconfirmed-counter]")?.getAttribute("data-unconfirmed-counter") };
          });
          readings.push(reading);
          if (reload) await page.screenshot({ path: path.join(out, `uk-${theme}-${width}.png`) });
          expect(pageErrors).toEqual([]);
        }
      } finally { await context.close(); }
    }
    expect(readings).toEqual(Array(8).fill({ ordered: true, confirmed: 1, count: "1" }));
  } finally { await browser.close(); served.stop(); }
}, 90_000);

browserTest("a restored receipt stays in send order until its own transcript entry arrives", async () => {
  const out = path.join(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "restored");
  fs.mkdirSync(out, { recursive: true });
  const served = await serveEvidenceFixture(path.join(process.env.TMPDIR ?? os.tmpdir(), "restored"), FIXTURE);
  const browser = await chromium.launch(LAUNCH);
  try {
    for (const lang of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const) {
      const url = served.base + "?case=restart-delivery&frame=bounded&lang=" + lang + "&state=";
      const { page, context, pageErrors } = await openFixture(browser, url + "restored",
        { width: 800, height: 844 }, theme, lang, "reduce", false, 1, new Date("2026-12-26T08:22:35Z"));
      try {
        for (const state of ["open", "reload", "transcribed"]) {
          if (state === "reload") await page.reload();
          if (state === "transcribed") await page.goto(url + state);
          await page.locator('[data-unconfirmed-counter="1"]').waitFor({ timeout: 5000 });
          await page.locator("[data-operator-delivery=confirmed]").first().waitFor({ state: "attached", timeout: 5000 });
          await page.evaluate(() => document.fonts.ready);
          const reading = await page.evaluate(lang => {
            const feed = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
            const words = lang === "uk" ? ["Перевір, чи", "Додаю до звіту", "Додай посилання", "Перевірив."]
              : ["Check that", "Adding the last", "Add a link", "I checked."];
            const positions = words.map(s => feed.innerText.indexOf(s));
            return { ordered: positions.every((n, i) => n >= 0 && (!i || n > positions[i - 1]!)),
              copies: feed.innerText.split(words[0]!).length - 1, confirmed: feed.querySelectorAll("[data-operator-delivery=confirmed]").length,
              canonical: !!feed.querySelector('[data-row-key="msg:restart-message"]') };
          }, lang);
          expect(reading).toEqual({ ordered: true, copies: 1, confirmed: 1, canonical: state === "transcribed" });
          if (state === "reload") await page.screenshot({ path: path.join(out, lang + "-" + theme + "-800.png") });
          expect(pageErrors).toEqual([]);
        }
        const label = page.getByText(lang === "uk" ? "Передано новому оркестратору" : "Passed to the new orchestrator");
        for (const state of ["redirected", "unverified"]) {
          await page.goto(url + state);
          await page.reload();
          const verified = state === "redirected";
          await page.locator(`[data-unconfirmed-counter="${verified ? 1 : 2}"]`).waitFor({ timeout: 5000 });
          if (verified) await label.waitFor({ timeout: 5000 });
          expect(await label.count()).toBe(Number(verified));
          expect(await page.locator("[data-operator-delivery=confirmed]").count()).toBe(Number(verified));
          expect(await page.locator("[data-send-again]").count()).toBe(0);
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ path: path.join(out, state + "-" + lang + "-" + theme + "-800.png") });
          expect(pageErrors).toEqual([]);
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); served.stop(); }
}, 90_000);
