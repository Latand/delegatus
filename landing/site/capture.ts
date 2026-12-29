/*
 * Renders the built landing (landing/site/dist/) for review:
 *
 *   bun landing/site/build.ts && CHROME_BIN=/usr/bin/google-chrome-stable bun landing/site/capture.ts
 *
 * At 1440×900 and 390×844, in English and Ukrainian: the full page, the first
 * screen, each section (the FAQ with every answer open), the hero's film as
 * its poster, playing, paused and ended and its chapter list open, the other
 * views of each frame, and the legacy-install joke. PNGs go to
 * LANDING_RENDER_DIR (default ~/Pictures/delegatus-review/landing/final/),
 * which is never committed. Page errors and the requests each frame left
 * unanswered, keyed by frame, are written beside them in report.json.
 *
 * `--only=en-1440` limits the run to one language and width.
 * `--scheme=light` asks the browser for a light colour scheme (default dark).
 * The page follows it; the film, the frames and the install box stay dark.
 *
 * `--check-fullscreen` puts each demo frame full screen through its control, in
 * both languages, portrait and landscape phone sizes and a touch tablet, once with the browser's Fullscreen API and once
 * as the overlay iPhone Safari gets. It asserts the frame's layout and scale, that the
 * control clears the product's own controls, that Esc and the control leave,
 * and that the page's scroll position comes back; PNGs go to
 * LANDING_RENDER_DIR (default /tmp/landing-fullscreen-renders/).
 *
 * `--check-prompt` expands both install prompts (Claude Code and Codex) in the
 * install section, in both languages and widths, and fails unless the
 * whole prompt can be read: nothing in it is clipped by the prompt or by an
 * ancestor, and its last line sits inside the page. PNGs go to
 * LANDING_RENDER_DIR.
 *
 * `--check-downloads` renders the install section with the app
 * downloads at 1440, 900 and 390 wide, in both languages and colour schemes,
 * and fails unless each button and line reads whole in the page's language,
 * links to a release asset, is at least 44 px tall and reaches 4.5:1 contrast,
 * and the first-open link matches the section's terminal link in size, colour,
 * underline and height.
 * PNGs and downloads-check.json go to LANDING_RENDER_DIR.
 *
 * `--check-conversation` opens the «A conversation» frame at 1440 in both
 * languages and fails unless the agent window fills the frame and its reader
 * wears the plain border, without the role ribbon or a focus ring nobody asked for.
 *
 * `--check-film` drives the hero's film at 1440×900 and 390×844 in both
 * languages, served as the Worker serves it (static assets without byte
 * ranges, /media/ through landing/media.ts over a binding that states no
 * length). It fails unless a cold load and
 * a scroll through the page fetch no film; a click plays it with sound and
 * captions on; a chapter seeks it with a byte-range request; it plays again
 * after its end; Enter on the button and Space on the player work; the
 * player goes full screen with its captions; reduced motion starts nothing;
 * and switching language swaps film, captions and chapter times; a film that
 * answers 404 raises the alert and plays on the next Watch. On a build
 * made with --no-films it checks the poster stands with no player instead.
 * film-check.json and PNGs go to LANDING_RENDER_DIR.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { chromium, type Frame, type Page } from "playwright-core";

import { type Locale } from "@/lib/i18n";

import { mediaResponse } from "../media";
import worker from "../worker";
import { createCaptureWorkerEnv, type CaptureEvent } from "./capture-stats";

type PerfRecord = {
  type: string;
  view?: string;
  results?: number;
  phone?: boolean;
  screen?: string;
  data?: { type?: string };
};
type PerfWindow = Window & {
  perfRecords: PerfRecord[];
  restoreSearch(): void;
};
/* What film-data.js gives the page. */
type FilmData = Record<Locale, { src: string | null; captions: string; duration: number; chapters: number[]; transcript: string[] }>;

const here = path.dirname(new URL(import.meta.url).pathname);
const dist = process.env.LANDING_DIST_DIR ?? path.join(here, "dist");
const out = process.env.LANDING_RENDER_DIR ?? path.join(os.homedir(), "Pictures/delegatus-review/landing/final");
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length) ?? null;
const colorScheme = process.argv.find((arg) => arg.startsWith("--scheme="))?.slice("--scheme=".length) === "light" ? "light" : "dark";
const fullscreenCheck = process.argv.includes("--check-fullscreen");
const eventsCheck = process.argv.includes("--check-events");
const promptCheck = process.argv.includes("--check-prompt");
const eventPoints: CaptureEvent[] = [];
const eventBodies: unknown[] = [];
const swipeCheck = process.argv.find((arg) => arg.startsWith("--check-swipe="))?.slice("--check-swipe=".length);
if (!fs.existsSync(path.join(dist, "demo/demo.js"))) throw new Error("landing/site/dist is not built: run bun landing/site/build.ts first");
fs.mkdirSync(out, { recursive: true });

/* The files as Workers static assets serve them: the whole file and its
   length, whatever Range asks for. */
const staticAssets = {
  async fetch(request: Request) {
    let pathname = decodeURIComponent(new URL(request.url).pathname);
    if (pathname.endsWith("/")) pathname += "index.html";
    const file = Bun.file(path.join(dist, path.normalize(pathname)));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : file.stream(), {
      headers: { "Content-Type": file.type, "Content-Length": String(file.size), ETag: `"${file.size}-${file.lastModified}"` },
    });
  },
};
/* What the asset binding hands the Worker: the same file with no
   Content-Length, so the films' lengths come from film.json as in production. */
const assetBinding = {
  async fetch(request: Request) {
    const response = await staticAssets.fetch(request);
    const headers = new Headers(response.headers);
    headers.delete("Content-Length");
    return new Response(response.body, { status: response.status, headers });
  },
};
/* Every request for /media/, with what it asked and what it got. */
const mediaLog: { path: string; range: string | null; status: number; bytes: number }[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/api/")) {
      if (eventsCheck) eventBodies.push(await request.clone().json());
      return worker.fetch(request, createCaptureWorkerEnv(eventPoints, {
        fetch: async () => new Response("not found", { status: 404 }),
      }));
    }
    /* /media/ runs the Worker first in production (wrangler.jsonc), which answers byte ranges. */
    if (pathname.startsWith("/media/")) {
      const response = await mediaResponse(request, assetBinding);
      const entry = { path: pathname, range: request.headers.get("Range"), status: response.status, bytes: 0 };
      mediaLog.push(entry);
      if (!response.body) return response;
      const counted = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { entry.bytes += chunk.byteLength; controller.enqueue(chunk); },
      }));
      return new Response(counted, { status: response.status, headers: response.headers });
    }
    return staticAssets.fetch(request);
  },
});
const base = process.env.LANDING_URL ?? `http://127.0.0.1:${server.port}/`;
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"], executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome-stable" });
const report: Record<string, unknown> = {};

/* Every live frame, in the page's order. */
const LIVE_FRAMES = [".live-run", ".live-auto", ".live-mem", ".live-open", ".live-use", ".live-phone"];

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900, phone: false },
  { name: "390", width: 390, height: 844, phone: true },
] as const;

const settle = (page: Page, ms: number) => page.waitForTimeout(ms);

/* The hero's film: its state, and waits on it, for the renders and the checks. */
type FilmState = { paused: boolean; ended: boolean; muted: boolean; volume: number; time: number; src: string; controls: boolean; captions: string; cue: string; poster: boolean; watch: boolean };
const filmState = (page: Page) => page.evaluate((): FilmState => {
  const video = document.querySelector<HTMLVideoElement>(".hero video")!;
  const track = [...video.textTracks].find((entry) => entry.mode === "showing");
  return {
    paused: video.paused, ended: video.ended, muted: video.muted, volume: video.volume, time: video.currentTime,
    src: video.getAttribute("src") ?? "", controls: video.controls, captions: track?.language ?? "",
    cue: [...(track?.activeCues ?? [])].map((cue) => (cue as VTTCue).text).join(" "),
    poster: !document.querySelector<HTMLElement>(".hero .poster")!.hidden, watch: !document.querySelector<HTMLElement>(".hero .watch")!.hidden,
  };
});
const filmData = (page: Page) => page.evaluate(() => (window as unknown as { DLG: { film: FilmData } }).DLG.film);
/* Playing, and the player has taken over from the poster (film.js marks that once play() settles). */
const playing = (page: Page) => page.waitForFunction(() => {
  const video = document.querySelector<HTMLVideoElement>(".hero video")!;
  return !video.paused && video.readyState >= 3 && document.querySelector(".hero [data-film]")!.hasAttribute("data-playing");
}, undefined, { timeout: 20_000 });
const filmRequests = () => mediaLog.filter((entry) => entry.path.endsWith(".mp4"));
const filmBytes = () => filmRequests().reduce((sum, entry) => sum + entry.bytes, 0);


async function frameOf(page: Page, selector: string): Promise<Frame> {
  await page.waitForFunction(selector => !document.querySelector(`${selector}[data-busy]`), selector, { timeout: 30_000 });
  if (await page.locator(`${selector} .demo-retry`).count()) throw new Error(`navigation failed in ${selector}`);
  const handle = await page.locator(`${selector} iframe`).last().elementHandle({ timeout: 20_000 });
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error(`no frame in ${selector}`);
  await page.waitForSelector(`${selector}[data-loaded]`, { timeout: 30_000 });
  return frame;
}

async function shoot(page: Page, selector: string, file: string) {
  const element = page.locator(selector).first();
  await element.scrollIntoViewIfNeeded();
  await settle(page, 300);
  await element.screenshot({ path: path.join(out, file) });
}

/* The install prompts, expanded: every line has to be readable, so the last
   step the agent is told to take is not cut off by the prompt's own box or by
   anything around it. */
async function checkPromptExpansion(lang: Locale, viewport: (typeof VIEWPORTS)[number]): Promise<string[]> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, colorScheme,
    ...(viewport.phone ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  const failures: string[] = [];
  await page.goto(`${base}?lang=${lang}`);
  for (const slot of ["footer"]) {
    for (const agent of ["claude", "codex"]) {
      const label = `${lang}-${viewport.name} ${slot} ${agent}`;
      const root = `[data-install="${slot}"]`;
      await page.locator(`${root} [role="tab"][data-agent="${agent}"]`).scrollIntoViewIfNeeded();
      await page.locator(`${root} [role="tab"][data-agent="${agent}"]`).click();
      if (await page.locator(`${root} .prompt`).getAttribute("data-open") !== "true") await page.locator(`${root} .prompt-more`).click();
      await settle(page, 700);
      const seen = await page.evaluate(({ root, agent, lang }) => {
        const pre = document.querySelector<HTMLElement>(`${root} .prompt pre`)!;
        const expected = (window as unknown as { DLG: { copy: { prompt: (agent: string, lang: string) => string } } }).DLG.copy.prompt(agent, lang);
        const lastLine = expected.trim().split("\n").pop()!.trim();
        const shown = (pre.textContent ?? "").trim();
        const range = document.createRange();
        range.selectNodeContents(pre);
        const rects = [...range.getClientRects()].filter((rect) => rect.height > 0);
        const inkBottom = Math.max(...rects.map((rect) => rect.bottom));
        /* The lowest edge any ancestor that clips its content leaves visible. */
        let visibleBottom = Infinity;
        for (let el: HTMLElement | null = pre; el; el = el.parentElement) {
          const overflowY = getComputedStyle(el).overflowY;
          if (overflowY !== "visible") visibleBottom = Math.min(visibleBottom, el.getBoundingClientRect().bottom);
        }
        return {
          complete: shown.endsWith(lastLine), lastLine,
          innerClipped: pre.scrollHeight - pre.clientHeight,
          ancestorClipped: Math.round(inkBottom - visibleBottom),
        };
      }, { root, agent, lang });
      if (!seen.complete) failures.push(`${label}: the prompt does not end with its last line ${JSON.stringify(seen.lastLine)}`);
      if (seen.innerClipped > 1) failures.push(`${label}: the prompt box hides ${seen.innerClipped}px of the prompt`);
      if (seen.ancestorClipped > 1) failures.push(`${label}: a container hides ${seen.ancestorClipped}px of the prompt`);
      await page.locator(`${root} .prompt`).screenshot({ path: path.join(out, `prompt-${label.replaceAll(" ", "-")}.png`) });
      await page.locator(`${root} .prompt-more`).click();
    }
  }
  await context.close();
  return failures;
}

/* A compositor touch gesture, aimed at the same visible surface a visitor touches.
   "before" records the published or unchanged build; "after" also asserts that
   the page scrolls exactly as it does over plain text, that no demo frame took
   any of the gesture, and who may touch a frame. */
async function checkSwipe() {
  if (swipeCheck !== "before" && swipeCheck !== "after") throw new Error("use --check-swipe=before or --check-swipe=after");
  type Row = {
    lang: Locale; viewport: string; surface: string; gesture: string; before: number; after: number; delta: number; available: number;
    reversal: number; frameMoved: boolean;
  };
  const rows: Row[] = [];
  const pointerRows: { viewport: string; frame: string; pointerEvents: string }[] = [];
  const failures: string[] = [];
  const surfaces = [
    ["install-prompt", '[data-install="footer"] .prompt pre'],
    ["hero-film", ".hero .cinema .screen"],
    ["open-composer", ".live-open iframe"],
    ["run-demo", ".live-run iframe"],
    ["auto-demo", ".live-auto iframe"],
    ["mem-demo", ".live-mem iframe"],
    ["open-demo", ".live-open iframe"],
    ["use-demo", ".live-use iframe"],
    ["phone-demo", ".live-phone iframe"],
    ["plain-text", ".sec-run .sec-head h2"],
  ] as const;
  /* Finger travel as [dx, dy] over twelve moves: "down" is a finger moving down. */
  const gestures = { "finger-up": [0, -300], "finger-down": [0, 300], diagonal: [-120, -160] } as const;
  const frameSelector = (selector: string) => selector.replace(" iframe", "");
  /* Every scroll position inside a frame; the demo must take none of a swipe. */
  const nestedScroll = (frame: Frame) => frame.evaluate(() => [...document.querySelectorAll<HTMLElement>("*")]
    .filter((node) => node.scrollTop !== 0 || node.scrollLeft !== 0)
    .map((node) => `${node.tagName}.${node.className}:${node.scrollTop},${node.scrollLeft}`).join("|"));
  const pointerOf = (page: Page) => page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll<HTMLIFrameElement>(".live iframe")].map((frame) => [frame.closest<HTMLElement>(".live")!.dataset.live!, getComputedStyle(frame).pointerEvents])));
  for (const viewport of [{ name: "390x844", width: 390, height: 844 }, { name: "375x667", width: 375, height: 667 }]) {
    for (const lang of ["en", "uk"] as Locale[]) {
      /* One recording and the frames around each swipe per viewport, for a before/after comparison. */
      const videoDir = path.join(out, `swipe-${swipeCheck}-video-${viewport.name}`);
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
        ...(lang === "en" ? { recordVideo: { dir: videoDir, size: { width: viewport.width, height: viewport.height } } } : {}),
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await page.goto(`${base}?lang=${lang}`);
      const frameShot = (surface: string, name: string) => surface.endsWith("-demo") && lang === "en"
        ? page.screenshot({ path: path.join(out, `swipe-${swipeCheck}-${viewport.name}-live-${surface.replace("-demo", "")}-${name}.png`) })
        : undefined;
      for (const [surface, selector] of surfaces) {
        const framed = selector.endsWith("iframe");
        if (framed) {
          await page.locator(frameSelector(selector)).scrollIntoViewIfNeeded();
          await frameOf(page, frameSelector(selector));
        }
        for (const [gesture, [dx, dy]] of Object.entries(gestures)) {
          const element = page.locator(selector).first();
          await element.scrollIntoViewIfNeeded();
          let point = await page.evaluate((selector) => {
            const rect = document.querySelector(selector)!.getBoundingClientRect();
            const max = document.documentElement.scrollHeight - innerHeight;
            const center = rect.top + Math.min(rect.height, 520) / 2;
            const aim = innerHeight / 2;
            scrollTo(0, Math.max(0, Math.min(max, scrollY + center - aim)));
            const positioned = document.querySelector(selector)!.getBoundingClientRect();
            return { x: Math.round(positioned.left + positioned.width / 2), y: Math.round(Math.max(positioned.top + 12, Math.min(positioned.bottom - 12, aim))) };
          }, selector);
          if (surface === "open-composer") {
            const field = (await frameOf(page, ".live-open")).locator("textarea").first();
            await field.waitFor({ state: "visible" });
            let rect = await field.boundingBox();
            if (!rect) throw new Error("conversation composer has no box");
            await page.evaluate((dy) => scrollBy(0, dy), rect.y + rect.height / 2 - viewport.height / 2);
            rect = await field.boundingBox();
            if (!rect) throw new Error("conversation composer moved out of view");
            point = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
          }
          await settle(page, 250);
          const frame = framed ? await frameOf(page, frameSelector(selector)) : null;
          if (gesture === "finger-up") await frameShot(surface, "0-start");
          const nestedBefore = frame ? await nestedScroll(frame) : "";
          const { before, available } = await page.evaluate((dy) => ({
            before: scrollY,
            available: dy < 0 ? document.documentElement.scrollHeight - innerHeight - scrollY : scrollY,
          }), dy);
          await page.evaluate(() => {
            const trace: number[] = [];
            (window as unknown as { swipeTrace: number[] | null }).swipeTrace = trace;
            const tick = () => {
              if ((window as unknown as { swipeTrace: number[] | null }).swipeTrace !== trace) return;
              trace.push(scrollY);
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1 }] });
          for (let step = 1; step <= 12; step += 1) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x + Math.round(dx * step / 12), y: point.y + Math.round(dy * step / 12), id: 1 }] });
            await settle(page, 16);
          }
          /* Rest before lifting: a drag, so a fling's speed (which varies with the load on the machine) adds nothing. */
          await settle(page, 150);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await settle(page, 450);
          const trace = await page.evaluate(() => {
            const all = (window as unknown as { swipeTrace: number[] | null }).swipeTrace ?? [];
            (window as unknown as { swipeTrace: number[] | null }).swipeTrace = null;
            return { all, after: scrollY };
          });
          /* The page may only move one way during a swipe: the largest step against the finger's direction. */
          const toward = dy < 0 ? 1 : -1;
          let reversal = 0;
          for (let index = 1; index < trace.all.length; index += 1) reversal = Math.max(reversal, -(trace.all[index] - trace.all[index - 1]) * toward);
          if (gesture === "finger-up") await frameShot(surface, "1-after-swipe-up");
          if (gesture === "finger-down") await frameShot(surface, "2-after-swipe-down");
          const frameMoved = frame ? await nestedScroll(frame) !== nestedBefore : false;
          rows.push({ lang, viewport: viewport.name, surface, gesture, before, after: trace.after, delta: trace.after - before, available, reversal, frameMoved });
        }
      }
      pointerRows.push(...Object.entries(await pointerOf(page)).map(([frame, pointerEvents]) => ({ viewport: `${viewport.name} ${lang}`, frame, pointerEvents })));
      if (swipeCheck === "after") {
        /* A landing tab under a frame still changes the frame's screen by a tap. */
        for (const [frameName, tab] of [
          ["run", '.sec-run [data-view="decision"]'], ["auto", '.sec-auto [data-view="decisions"]'], ["mem", '.sec-mem [data-view="curator"]'],
          ["open", '.sec-open [data-view="search"]'], ["use", '.sec-use [data-view="task"]'], ["phone", '.sec-reach [data-view="decision"]'],
        ] as const) {
          const key = `${lang} ${viewport.name} ${frameName} tab`;
          await page.locator(`.live-${frameName}`).scrollIntoViewIfNeeded();
          await frameOf(page, `.live-${frameName}`);
          await page.locator(tab).scrollIntoViewIfNeeded();
          await page.locator(tab).tap();
          await page.waitForFunction((name) => document.querySelector(`.live-${name}[data-busy]`) !== null || document.querySelector(`.live-${name}[data-loaded]`) !== null, frameName, { timeout: 10_000 });
          await frameOf(page, `.live-${frameName}`);
          const selected = await page.locator(tab).getAttribute("aria-selected");
          if (selected !== "true") failures.push(`${key}: tap did not select the tab`);
          if (frameName === "phone" && lang === "en") await page.screenshot({ path: path.join(out, `swipe-after-${viewport.name}-phone-tab-decision.png`) });
          console.log(`${key}: aria-selected=${selected}`);
        }
        /* Full screen is where a visitor uses the demo itself: the frame takes touch there only. */
        const run = page.locator(".live-run");
        await run.scrollIntoViewIfNeeded();
        await page.locator(".sec-run .stage-wrap > .fs-btn").tap();
        await page.waitForFunction(() => getComputedStyle(document.querySelector(".live-run iframe")!).pointerEvents === "auto", null, { timeout: 5_000 }).catch(() => undefined);
        const inside = (await pointerOf(page)).run;
        if (inside !== "auto") failures.push(`${lang} ${viewport.name}: run frame is ${inside} in full screen`);
        await page.locator(".sec-run .stage-wrap > .fs-btn").tap();
        await page.waitForFunction(() => getComputedStyle(document.querySelector(".live-run iframe")!).pointerEvents === "none", null, { timeout: 5_000 }).catch(() => undefined);
        const outside = (await pointerOf(page)).run;
        if (outside !== "none") failures.push(`${lang} ${viewport.name}: run frame is ${outside} after leaving full screen`);
        console.log(`${lang} ${viewport.name} run frame pointer-events: full screen ${inside}, after leaving ${outside}`);
      }
      const video = page.video();
      await context.close();
      if (video) {
        await video.saveAs(path.join(out, `swipe-${swipeCheck}-${viewport.name}.webm`));
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    }
  }
  /* Who may touch a frame, by device: a phone turned sideways is still a touch phone; a mouse keeps its frames. */
  const FRAMES = ["run", "auto", "mem", "open", "use", "phone"] as const;
  const every = (pointer: string) => Object.fromEntries(FRAMES.map((frame) => [frame, pointer])) as Record<(typeof FRAMES)[number], string>;
  const devices = [
    { name: "844x390 touch", width: 844, height: 390, touch: true, expect: every("none") },
    { name: "1440x900 mouse", width: 1440, height: 900, touch: false, expect: every("auto") },
    { name: "600x900 mouse", width: 600, height: 900, touch: false, expect: every("auto") },
    { name: "1024x1366 touch tablet", width: 1024, height: 1366, touch: true, expect: { ...every("auto"), phone: "none" } },
  ];
  for (const device of devices) {
    const context = await browser.newContext({ viewport: { width: device.width, height: device.height }, ...(device.touch ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    const page = await context.newPage();
    await page.goto(`${base}?lang=en`);
    for (const name of FRAMES) {
      await page.locator(`.live-${name}`).scrollIntoViewIfNeeded();
      await frameOf(page, `.live-${name}`);
    }
    const pointers = await pointerOf(page);
    for (const [frame, pointerEvents] of Object.entries(pointers)) {
      pointerRows.push({ viewport: device.name, frame, pointerEvents });
      const expected = device.expect[frame as (typeof FRAMES)[number]];
      if (swipeCheck === "after" && pointerEvents !== expected) failures.push(`${device.name}: ${frame} frame is ${pointerEvents}, expected ${expected}`);
    }
    await context.close();
  }
  fs.writeFileSync(path.join(out, `swipe-${swipeCheck}.json`), `${JSON.stringify({ url: base, viewports: "390x844 and 375x667 touch DPR3", rows, pointerRows }, null, 2)}\n`);
  for (const row of rows) console.log(`${row.lang} ${row.viewport} ${row.surface} ${row.gesture}: ${row.before} -> ${row.after} (${row.delta}) reversal ${row.reversal.toFixed(1)} frame moved ${row.frameMoved}`);
  for (const row of pointerRows) console.log(`pointer-events ${row.viewport} ${row.frame}: ${row.pointerEvents}`);
  if (swipeCheck === "after") {
    for (const row of rows) {
      const control = rows.find((candidate) => candidate.lang === row.lang && candidate.viewport === row.viewport && candidate.gesture === row.gesture && candidate.surface === "plain-text")!;
      const expected = Math.sign(control.delta) * Math.min(Math.abs(control.delta), row.available);
      const key = `${row.lang}/${row.viewport}/${row.surface}/${row.gesture}`;
      if (Math.abs(row.delta - expected) > 4) failures.push(`${key}: page moved ${row.delta}, plain text moves ${expected}`);
      if (row.reversal > 1) failures.push(`${key}: page stepped back ${row.reversal.toFixed(1)} px`);
      if (row.frameMoved) failures.push(`${key}: a scroll area inside the frame took the gesture`);
    }
    for (const row of pointerRows.filter((candidate) => /^(390x844|375x667) /.test(candidate.viewport))) {
      if (row.pointerEvents !== "none") failures.push(`${row.viewport}: ${row.frame} frame is ${row.pointerEvents}, expected none`);
    }
    if (failures.length) throw new Error(`swipe check failed:\n${failures.join("\n")}`);
    console.log("swipe check: every demo frame scrolls the page as plain text does");
  }
}

/* Each frame full screen: the size the product runs at, the control's place,
   the way out, and the page where the visitor left it. */
async function checkFullscreen() {
  const dir = process.env.LANDING_RENDER_DIR ?? "/tmp/landing-fullscreen-renders";
  fs.mkdirSync(dir, { recursive: true });
  const frames = [["run", ".live-run"], ["auto", ".live-auto"], ["mem", ".live-mem"], ["open", ".live-open"], ["use", ".live-use"], ["phone", ".live-phone"]] as const;
  const LABELS = { en: { enter: "Full screen", exit: "Exit full screen" }, uk: { enter: "На весь екран", exit: "Вийти з повного екрана" } };
  const failures: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const modeOnly = process.argv.find((arg) => arg.startsWith("--fs-mode="))?.slice("--fs-mode=".length);
  for (const mode of ["native", "overlay"] as const) {
    if (modeOnly && modeOnly !== mode) continue;
    for (const lang of ["en", "uk"] as Locale[]) {
      for (const viewport of [
        ...VIEWPORTS,
        { name: "844-landscape", width: 844, height: 390, phone: true },
        { name: "390-short", width: 390, height: 480, phone: true },
        { name: "1024-tablet", width: 1024, height: 768, phone: false, tablet: true },
      ]) {
        const touch = viewport.phone || "tablet" in viewport;
        if (only && only !== `${lang}-${viewport.name}`) continue;
        /* iPad Safari has element fullscreen, so a tablet never gets the overlay. */
        if ("tablet" in viewport && mode === "overlay") continue;
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, colorScheme,
          ...(touch ? { hasTouch: true, isMobile: true } : {}),
        });
        /* iPhone Safari has no element fullscreen: the page must run without the API. */
        if (mode === "overlay") await context.addInitScript(() => {
          for (const name of ["requestFullscreen", "webkitRequestFullscreen"]) Object.defineProperty(Element.prototype, name, { value: undefined, configurable: true });
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(`${base}?lang=${lang}`);
        for (const [name, selector] of frames) {
          const key = `${mode}-${lang}-${viewport.name}-${name}`;
          const fail = (why: string) => failures.push(`${key}: ${why}`);
          await page.locator(selector).scrollIntoViewIfNeeded();
          await frameOf(page, selector);
          await settle(page, 1200);
          const button = page.locator(`${selector} > .fs-btn, .stage-wrap:has(> ${selector}) > .fs-btn`);
          /* Where the page stood, and what the frame looked like, before. */
          await page.evaluate((top) => window.scrollTo(0, top), (await page.evaluate(() => scrollY)) + 37);
          await button.scrollIntoViewIfNeeded();
          await settle(page, 200);
          const measure = (selector: string) => page.evaluate((selector) => {
            const live = document.querySelector<HTMLElement>(selector)!;
            const iframe = live.querySelector<HTMLIFrameElement>("iframe")!;
            const rect = iframe.getBoundingClientRect();
            const host = live.querySelector<HTMLElement>(".live-frame")!;
            const btn = (live.closest(".stage-wrap") ?? live).querySelector<HTMLElement>(":scope > .fs-btn, :scope > .live-frame ~ .fs-btn")!;
            const b = btn.getBoundingClientRect();
            /* The product's own controls, in page coordinates. */
            const doc = iframe.contentDocument!;
            const k = rect.width / iframe.offsetWidth;
            const hits = [...doc.querySelectorAll<HTMLElement>("button, a[href], input, textarea, [role=button], [role=tab]")].filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              const left = rect.left + r.left * k, top = rect.top + r.top * k, right = left + r.width * k, bottom = top + r.height * k;
              /* Only what a visitor can see: not clipped away by the frame. */
              return left < b.right && right > b.left && top < b.bottom && bottom > b.top
                && right > host.getBoundingClientRect().left && left < host.getBoundingClientRect().right
                && bottom > host.getBoundingClientRect().top && top < host.getBoundingClientRect().bottom;
            }).map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 20) ?? el.tagName);
            return {
              scrollY, src: iframe.src, layout: `${iframe.offsetWidth}x${iframe.offsetHeight}`, transform: getComputedStyle(iframe).transform,
              phone: live.dataset.mode === "phone", fixed: live.hasAttribute("data-fixed"), expectedPhone: `${live.dataset.pw}x${live.dataset.ph}`,
              bounds: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
              hostBounds: (() => { const r = host.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })(),
              radius: getComputedStyle(iframe).borderRadius,
              viewport: `${innerWidth}x${innerHeight}`, host: `${host.clientWidth}x${host.clientHeight}`,
              label: btn.getAttribute("aria-label"), button: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) },
              covers: hits, native: Boolean(document.fullscreenElement), full: live.closest("[data-fs]") !== null,
              rootBox: (() => { const r = (live.closest(".stage-wrap") ?? live).getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`; })(),
              chrome: (() => { const r = (live.closest(".stage-wrap") ?? live).getBoundingClientRect(); return Math.round(r.height - host.clientHeight); })(),
            };
          }, selector);
          const before = await measure(selector);
          if (before.covers.length) fail(`control covers ${before.covers.join(", ")} before full screen`);
          if (mode === "native") await page.screenshot({ path: path.join(dir, `${lang}-${viewport.name}-${name}-page.png`) });
          const handle = await page.locator(`${selector} iframe`).last().elementHandle();
          await button.click();
          await settle(page, 700);
          const inside = await measure(selector);
          const [vw, vh] = inside.viewport.split("x").map(Number);
          const [lw, lh] = inside.layout.split("x").map(Number);
          const [hw, hh] = inside.host.split("x").map(Number);
          if (!inside.full) fail("root did not enter full screen");
          if (mode === "native" && !inside.native) fail("native fullscreen did not start");
          if (mode === "overlay" && inside.native) fail("overlay run went native");
          const checkPhone = (value: typeof inside) => {
            if (value.layout !== value.expectedPhone) fail(`phone viewport changed to ${value.layout}`);
            if (value.bounds.width > lw + 1 || value.bounds.height > lh + 1) fail("phone enlarged above its canonical size");
            if (value.bounds.left < value.hostBounds.left + 11 || value.bounds.right > value.hostBounds.right - 11
              || value.bounds.top < value.hostBounds.top + 11 || value.bounds.bottom > value.hostBounds.bottom - 11) fail("phone escaped its frame");
            if (parseFloat(value.radius) < 1) fail("phone frame lost its rounded corners");
          };
          if (before.phone) checkPhone(before);
          if (viewport.phone && !inside.phone) fail("touch phone switched to desktop layout");
          if ("tablet" in viewport && !inside.fixed && (before.phone || inside.phone)) fail("touch tablet switched to phone layout");
          if (inside.phone) checkPhone(inside);
          else if (lw !== vw || lh !== hh || hw !== vw) fail(`iframe ${inside.layout}, frame area ${inside.host}, viewport ${inside.viewport}`);
          if (inside.chrome !== vh - hh || inside.rootBox !== `0,0 ${vw}x${vh}`) fail(`root ${inside.rootBox}, chrome ${inside.chrome}`);
          if (!inside.phone && inside.transform !== "none") fail(`scale is ${inside.transform}`);
          if (inside.src !== before.src || (await page.locator(`${selector} iframe`).last().elementHandle().then((h) => h && handle && h.evaluate((a, b) => a === b, handle)).catch(() => false)) !== true) fail("iframe reloaded");
          if (inside.covers.length) fail(`exit control covers ${inside.covers.join(", ")}`);
          if (inside.label !== LABELS[lang].exit || before.label !== LABELS[lang].enter) fail(`labels "${before.label}" / "${inside.label}"`);
          await page.screenshot({ path: path.join(dir, `${lang}-${viewport.name}-${name}-${mode}.png`) });
          if (name === "run" && mode === "overlay") {
            /* The window changing size while full screen. */
            await page.setViewportSize({ width: viewport.width === 1440 ? 1100 : 360, height: viewport.height === 900 ? 700 : 640 });
            await settle(page, 700);
            const resized = await measure(selector);
            const [rw] = resized.viewport.split("x").map(Number);
            const [w2, h2] = resized.layout.split("x").map(Number);
            const [, hh2] = resized.host.split("x").map(Number);
            if (resized.phone) checkPhone(resized);
            else if (w2 !== rw || h2 !== hh2 || resized.transform !== "none") fail(`after resize iframe ${resized.layout} in ${resized.viewport}`);
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            await settle(page, 500);
          }
          /* Out again: Esc in the overlay (also from inside the product), the control in the API mode. */
          if (mode === "overlay") {
            await page.evaluate((selector) => document.querySelector(selector)!.querySelector("iframe")!.contentDocument!.body.focus(), selector);
            await page.keyboard.press("Escape");
          } else await page.locator(`${selector} > .fs-btn, .stage-wrap:has(> ${selector}) > .fs-btn`).click();
          await settle(page, 700);
          const after = await measure(selector);
          if (after.phone) checkPhone(after);
          if (after.full || after.native) fail("still full screen after leaving");
          if (Math.abs(after.scrollY - before.scrollY) > 1) fail(`scroll ${before.scrollY} -> ${after.scrollY}`);
          if (after.layout !== before.layout || after.transform !== before.transform) fail(`size ${before.layout} ${before.transform} -> ${after.layout} ${after.transform}`);
          if (after.label !== before.label) fail(`label ${before.label} -> ${after.label}`);
          rows.push({ key, viewport: inside.viewport, layout: inside.layout, frameArea: inside.host, chromePx: inside.chrome, scale: inside.transform, native: inside.native, scrollBefore: before.scrollY, scrollAfter: after.scrollY, control: before.label, exit: inside.label });
        }
        if (errors.length) failures.push(`${mode}-${lang}-${viewport.name}: page errors ${errors.join("; ")}`);
        await context.close();
      }
    }
  }
  fs.writeFileSync(path.join(dir, "fullscreen-check.json"), `${JSON.stringify({ rows, failures }, null, 2)}\n`);
  for (const row of rows) console.log(JSON.stringify(row));
  for (const failure of failures) console.error(failure);
  console.log(failures.length ? `${failures.length} failure(s)` : `${rows.length} full-screen cases hold`);
  return failures.length === 0;
}

// The browser sends real beacons to the local Worker with a recording binding.
// No external analytics request is made by this check.
async function checkEvents() {
  if (process.env.LANDING_URL) throw new Error("--check-events requires the local recording server");
  const rows: Record<string, unknown>[] = [];
  for (const lang of ["en", "uk"] as Locale[]) {
    for (const viewport of VIEWPORTS) {
      const key = `${lang}-${viewport.name}`;
      if (only && only !== key) continue;
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        ...(viewport.phone ? { hasTouch: true, isMobile: true } : {}),
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript((phone) => {
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
        if (phone) Object.defineProperty(document, "fullscreenEnabled", { value: false });
      }, viewport.phone);
      eventPoints.length = 0;
      eventBodies.length = 0;
      const action = async (run: () => Promise<unknown>, event: string, agent = "") => {
        const before = eventPoints.length;
        const response = page.waitForResponse((response) =>
          new URL(response.url()).pathname === "/api/event" && response.request().method() === "POST");
        await run();
        if ((await response).status() !== 204) throw new Error(`${key}: ${event} did not return 204`);
        await settle(page, 100);
        if (eventPoints.length !== before + 1) throw new Error(`${key}: wrong or duplicated ${event} data point`);
        exact(event, agent);
      };
      const exact = (event: string, agent = "") => {
        const expected = { event, ...(agent ? { agent } : {}), lang, country: "" };
        if (JSON.stringify(eventPoints.at(-1)) !== JSON.stringify(expected)) throw new Error(`${key}: wrong ${event} data point`);
        const body = { event, lang, ...(agent ? { agent } : {}) };
        if (JSON.stringify(eventBodies.at(-1)) !== JSON.stringify(body)) throw new Error(`${key}: unexpected beacon fields`);
      };
      try {
        await page.goto(`${base}?lang=${lang}`);
        await settle(page, 600);
        if (eventPoints.length) throw new Error(`${key}: load counted an event`);
        /* The film sends nothing: not its start, not a chapter, not the chapter list. */
        const film = await page.evaluate(() => Boolean((window as unknown as { DLG: { film: Record<string, { src: string | null }> } }).DLG.film[document.documentElement.lang]?.src));
        if (film) {
          await page.locator(".hero .watch").click();
          await playing(page);
          await page.locator(".hero .toggle").click();
          await page.locator('#chapters [data-chapter="3"]').click();
          await playing(page);
          await page.evaluate(() => document.querySelector<HTMLVideoElement>(".hero video")!.pause());
          await settle(page, 300);
          if (eventPoints.length || eventBodies.length) throw new Error(`${key}: the film sent an event`);
        }
        await page.evaluate(() => scrollTo(0, 0));
        for (const install of ["footer"]) {
          const slot = `[data-install="${install}"]`;
          for (const agent of ["claude", "codex"]) {
            await page.locator(`${slot} [data-agent="${agent}"]`).click();
            await action(() => page.locator(`${slot} [data-copy-prompt]`).click(), "copy_prompt", agent);
          }
          await page.locator(`${slot} .legacy-link`).click();
          await action(() => page.locator(`${slot} [data-copy-cmd]`).click(), "copy_legacy");
          await page.locator(`${slot} .legacy-link`).click();
        }
        await page.locator(".live-run").scrollIntoViewIfNeeded();
        await frameOf(page, ".live-run");
        await action(() => page.locator('.sec-run .fs-btn').click(), "fullscreen_open");
        await page.locator('.sec-run .fs-btn').click();
        await page.waitForFunction(() => !document.documentElement.classList.contains("fs-lock"));
        await settle(page, 200);
        if (eventPoints.length !== 4) throw new Error(`${key}: unrelated controls counted events`);
        const points = [...eventPoints];
        // Missing/throwing beacon support cannot break copy or full-screen controls.
        await page.evaluate(() => { Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: undefined }); });
        await page.locator('[data-install="footer"] [data-copy-prompt]').evaluate((button) => button.removeAttribute("data-copied"));
        await page.locator('[data-install="footer"] [data-copy-prompt]').click();
        if (await page.locator('[data-install="footer"] [data-copy-prompt]').getAttribute("data-copied") === null) {
          throw new Error(`${key}: unavailable analytics blocked copy`);
        }
        await page.evaluate(() => { Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: () => { throw new Error("blocked"); } }); });
        await page.locator('.sec-run .fs-btn').click();
        await page.waitForFunction(() => document.documentElement.classList.contains("fs-lock"));
        await page.locator('.sec-run .fs-btn').click();
        await page.waitForFunction(() => !document.documentElement.classList.contains("fs-lock"));
        if (eventPoints.length !== 4) throw new Error(`${key}: unavailable analytics wrote a point`);
        if (errors.length) throw new Error(`${key}: ${errors.join("; ")}`);
        rows.push({ key, points, beacons: [...eventBodies], errors });
        console.log(`${key}: 4 real beacons, exact points, none from the film, ${viewport.phone ? "overlay" : "native"} full screen; unavailable analytics leaves actions working`);
      } finally {
        await context.close();
      }
    }
  }
  fs.writeFileSync(path.join(out, "events-check.json"), `${JSON.stringify(rows, null, 2)}\n`);
}

if (eventsCheck) {
  try { await checkEvents(); } finally { await browser.close(); server.stop(true); }
  process.exit(0);
}

if (promptCheck) {
  const failures: string[] = [];
  try {
    for (const lang of ["en", "uk"] as Locale[]) {
      for (const viewport of VIEWPORTS) {
        if (only && only !== `${lang}-${viewport.name}`) continue;
        failures.push(...await checkPromptExpansion(lang, viewport));
      }
    }
  } finally { await browser.close(); server.stop(true); }
  for (const failure of failures) console.error(failure);
  console.log(failures.length ? `${failures.length} clipped prompt(s)` : "every expanded prompt reads to its last line");
  process.exit(failures.length ? 1 : 0);
}

/* The app downloads in the install section, at 1440×900, at 900 (between the two
   named widths) and at 390×844, in both languages and under a dark and a light
   colour scheme. Each label, requirement line and the first-open note must lie
   whole inside its link or the window, read in the page's language, link to
   its download route, stay a comfortable target, and reach 4.5:1 against the
   page; the page must not scroll sideways. */
async function checkDownloads(): Promise<string[]> {
  const failures: string[] = [];
  const rows: unknown[] = [];
  const widths = [VIEWPORTS[0], { name: "900", width: 900, height: 900, phone: false }, VIEWPORTS[1]] as const;
  for (const lang of ["en", "uk"] as Locale[]) {
    for (const viewport of widths) {
      for (const scheme of ["dark", "light"] as const) {
        const label = `${lang}-${viewport.name}-${scheme}`;
        if (only && !label.startsWith(only)) continue;
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.phone ? 3 : 1, colorScheme: scheme,
          ...(viewport.phone ? { hasTouch: true, isMobile: true } : {}),
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(`${base}?lang=${lang}`);
        await page.locator(".start-head").screenshot({ path: path.join(out, `start-${label}.png`) });
        await page.locator(".start .legacy-link").click();
        await page.locator(".start .legacy-box").screenshot({ path: path.join(out, `terminal-${label}.png`) });
        /* Measured as the window shows them, scrolled until the block is whole. */
        await page.locator(".get-app").evaluate((el) => el.scrollIntoView({ block: "center" }));
        await settle(page, 400);
        await page.screenshot({ path: path.join(out, `downloads-${label}-window.png`) });
        const seen = await page.evaluate(() => {
          const strings = (window as unknown as { DLG: { copy: { strings: Record<string, Record<string, string>> } } }).DLG.copy.strings;
          const lang = document.documentElement.lang;
          const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
          const rgb = (color: string) => {
            probe.clearRect(0, 0, 1, 1);
            probe.fillStyle = color;
            probe.fillRect(0, 0, 1, 1);
            return [...probe.getImageData(0, 0, 1, 1).data].slice(0, 3);
          };
          const luminance = (color: string) => {
            const [r, g, b] = rgb(color).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
          };
          const band = getComputedStyle(document.documentElement).backgroundColor;
          const contrast = (el: Element, background = band) => {
            const [a, b] = [luminance(getComputedStyle(el).color), luminance(background)].sort((x, y) => y - x);
            return Math.round(((a! + 0.05) / (b! + 0.05)) * 100) / 100;
          };
          const textRects = (el: Element) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
          };
          const outside = (el: Element, box: DOMRect) => textRects(el).some((rect) => rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5);
          const view = new DOMRect(0, 0, innerWidth, innerHeight);
          const links = [...document.querySelectorAll<HTMLAnchorElement>(".dl-btn")].map((link) => {
            const text = link.querySelector("span")!;
            const box = link.getBoundingClientRect();
            const style = getComputedStyle(link);
            const inner = new DOMRect(box.left + parseFloat(style.paddingLeft), box.top, box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), box.height);
            return {
              kind: link.dataset.download, href: link.href, text: text.textContent, expected: strings[lang]![`app.${link.dataset.download}`],
              width: Math.round(box.width), height: Math.round(box.height), lines: new Set(textRects(text).map((rect) => Math.round(rect.top))).size,
              cutByLink: outside(text, inner), cutByWindow: outside(text, view), contrast: contrast(text),
            };
          });
          const lines = [...document.querySelectorAll(".get-app-lead, .dl-needs, .get-app-note, .get-app-note a")].map((el) => ({
            text: el.textContent!.trim().replace(/\s+/g, " "), cutByWindow: outside(el, view), contrast: contrast(el),
          }));
          /* The first-open link reads as the section's other text link. */
          const linkLook = (el: Element) => {
            const style = getComputedStyle(el);
            return { fontSize: style.fontSize, color: style.color, decoration: style.textDecorationColor, offset: style.textUnderlineOffset, height: Math.round(el.getBoundingClientRect().height) };
          };
          const firstOpen = linkLook(document.querySelector(".get-app-note a")!);
          const sibling = linkLook(document.querySelector(".start .legacy-link")!);
          return {
            links, lines, firstOpen, sibling,
            terminal: [...document.querySelectorAll(".legacy-box code")].map(el =>
              contrast(el, getComputedStyle(el.closest(".legacy-box")!).backgroundColor)),
            expectedLines: ["app.lead", "app.macNeeds", "app.debNeeds"].map((key) => strings[lang]![key]!.replace(/\s+/g, " ")),
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        if (seen.terminal.length !== 2 || seen.terminal.some(ratio => ratio < 4.5)) failures.push(`${label}: terminal contrast ${seen.terminal}`);
        for (const link of seen.links) {
          if (link.text !== link.expected) failures.push(`${label}: the ${link.kind} button reads ${JSON.stringify(link.text)}, not ${JSON.stringify(link.expected)}`);
          if (new URL(link.href).pathname !== `/download/${link.kind}`) failures.push(`${label}: the ${link.kind} button links to ${link.href}`);
          if (link.cutByLink) failures.push(`${label}: the ${link.kind} label runs out of its button`);
          if (link.cutByWindow) failures.push(`${label}: the ${link.kind} label runs out of the window`);
          if (link.height < 44) failures.push(`${label}: the ${link.kind} button is ${link.height}px tall`);
          if (link.contrast < 4.5) failures.push(`${label}: the ${link.kind} label has contrast ${link.contrast}`);
        }
        for (const [index, key] of seen.expectedLines.entries()) {
          if (seen.lines[index]!.text !== key) failures.push(`${label}: line ${index} reads ${JSON.stringify(seen.lines[index]!.text)}`);
        }
        for (const line of seen.lines) {
          if (line.cutByWindow) failures.push(`${label}: ${JSON.stringify(line.text)} runs out of the window`);
          if (line.contrast < 4.5) failures.push(`${label}: ${JSON.stringify(line.text)} has contrast ${line.contrast}`);
        }
        for (const key of ["fontSize", "color", "decoration", "offset", "height"] as const) {
          if (seen.firstOpen[key] !== seen.sibling[key]) failures.push(`${label}: the first-open link's ${key} is ${seen.firstOpen[key]}, the band's terminal link's is ${seen.sibling[key]}`);
        }
        if (seen.overflowX > 0) failures.push(`${label}: the page scrolls sideways by ${seen.overflowX}px`);
        if (errors.length) failures.push(`${label}: page errors ${errors.join("; ")}`);
        await page.locator(".band-inner").screenshot({ path: path.join(out, `downloads-${label}.png`) });
        rows.push({ label, ...seen, errors });
        await context.close();
      }
    }
  }
  fs.writeFileSync(path.join(out, "downloads-check.json"), `${JSON.stringify(rows, null, 2)}\n`);
  return failures;
}

if (process.argv.includes("--check-downloads")) {
  let failures: string[] = [];
  try { failures = await checkDownloads(); } finally { await browser.close(); server.stop(true); }
  for (const failure of failures) console.error(failure);
  console.log(failures.length ? `${failures.length} download problem(s)` : `both downloads read whole in every case; renders in ${out}`);
  process.exit(failures.length ? 1 : 0);
}

/* The «A conversation» frame opens a builder in the agent window. The window
   is the whole frame, with no margin of board round it, and its reader wears
   the plain border: no builder's amber ribbon round the frame, and the role
   named the quiet way, with no ribbon tag. Desktop only: the phone frame has
   no agent window. */
async function checkConversation() {
  const failures: string[] = [];
  for (const lang of ["en", "uk"] as Locale[]) {
    for (const viewport of VIEWPORTS.filter((entry) => !entry.phone)) {
      const key = `${lang}-${viewport.name}`;
      if (only && only !== key) continue;
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, colorScheme });
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(`${base}?lang=${lang}`);
        await page.locator(".live-open").scrollIntoViewIfNeeded();
        const frame = await frameOf(page, ".live-open");
        await frame.waitForSelector("[data-agent-window] [data-kanban-reader] [data-tool-row]", { timeout: 30_000 });
        await settle(page, 1200);
        const seen = await frame.evaluate(() => {
          const window_ = document.querySelector<HTMLElement>("[data-agent-window-frame]")!;
          const rect = window_.getBoundingClientRect();
          const reader = window_.querySelector<HTMLElement>(".reader.conv[data-role-host]");
          const mark = reader?.querySelector<HTMLElement>(".role-mark");
          return {
            window: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, radius: getComputedStyle(window_).borderTopLeftRadius },
            frame: { width: innerWidth, height: innerHeight },
            role: reader?.dataset.role ?? null,
            ribbon: reader ? getComputedStyle(reader, "::after").display : null,
            border: reader ? getComputedStyle(reader).borderTopWidth : null,
            ring: reader ? getComputedStyle(reader).boxShadow : null,
            tag: mark ? { background: getComputedStyle(mark).backgroundColor, clipPath: getComputedStyle(mark).clipPath } : null,
          };
        });
        await shoot(page, ".live-open", `${key}-3-open-conversation-check.png`);
        const fail = (why: string) => failures.push(`${key}: ${why} ${JSON.stringify(seen)}`);
        if (Math.abs(seen.window.x) > 1 || Math.abs(seen.window.y) > 1 || Math.abs(seen.window.width - seen.frame.width) > 1 || Math.abs(seen.window.height - seen.frame.height) > 1) fail("the agent window leaves a margin of board round it");
        if (seen.window.radius !== "0px") fail("the agent window rounds its corners inside the frame");
        if (!seen.role || seen.role === "orchestrator") fail("the frame opens no builder");
        if (seen.ribbon !== "none") fail("the reader wears the role ribbon");
        if (seen.border !== "1px") fail("the reader has no plain border");
        if (seen.ring !== "none") fail("the reader wears the keyboard's focus ring though nobody touched the frame");
        if (seen.tag && (seen.tag.background !== "rgba(0, 0, 0, 0)" || seen.tag.clipPath !== "none")) fail("the role reads as a ribbon tag");
        if (errors.length) fail(`page errors ${errors.join("; ")}`);
        console.log(`${key}: ${JSON.stringify(seen)}`);
      } finally { await context.close(); }
    }
  }
  for (const failure of failures) console.error(failure);
  console.log(failures.length ? `${failures.length} failure(s)` : "the conversation frame is the agent window, plain and whole");
  return failures.length === 0;
}

if (process.argv.includes("--check-conversation")) {
  let ok = false;
  try { ok = await checkConversation(); } finally { await browser.close(); server.stop(true); }
  process.exit(ok ? 0 : 1);
}

if (fullscreenCheck) {
  let ok = false;
  try { ok = await checkFullscreen(); } finally { await browser.close(); server.stop(true); }
  process.exit(ok ? 0 : 1);
}

if (swipeCheck) {
  try { await checkSwipe(); } finally { await browser.close(); server.stop(true); }
  process.exit(0);
}


/* Performance cases share this driver, its ephemeral server and one browser.
   --perf=before (observe) / --perf=after (also enforce scroll regression).
   LANDING_URL can select the published site; LANDING_RENDER_DIR holds traces. */
const perfLabel = process.argv.find((arg) => arg.startsWith("--perf="))?.split("=")[1];
async function performanceCase(viewport: (typeof VIEWPORTS)[number]) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1,
    isMobile: viewport.phone, hasTouch: viewport.phone });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.addInitScript(() => {
    const records: Record<string, unknown>[] = [];
    Object.assign(window, { perfRecords: records });
    for (const type of ["longtask", "paint", "largest-contentful-paint"]) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) records.push({ type, at: entry.startTime, duration: entry.duration });
      }).observe({ type, buffered: true });
    }
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function(options) {
      records.push({ type: "focus", at: performance.now(), tag: this.tagName, label: this.getAttribute("aria-label"), options });
      return focus.call(this, options);
    };
    addEventListener("message", (event) => {
      if (event.data?.type?.startsWith("dlg:")) records.push({ type: "message", at: performance.now(), data: event.data });
      if (event.data?.type === "dlg:viewed") {
        const doc = (event.source as Window | null)?.document;
        if (doc) records.push({ type: "view-ack", at: performance.now(), view: event.data.view,
          phone: doc.documentElement.hasAttribute("data-demo-phone"),
          screen: doc.querySelector("[data-mobile2-screen]")?.getAttribute("data-mobile2-screen"),
          results: doc.querySelectorAll("[data-search-result]").length });
      }
    });
    addEventListener("scroll", () => records.push({ type: "scroll", at: performance.now(), y: scrollY }));
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  const result: Record<string, unknown> = { url: base, browser: browser.version(), cpuThrottle: 4, viewport, errors };
  async function trace(name: string, action: () => Promise<unknown>) {
    await browser.startTracing(page, { screenshots: false, categories: ["devtools.timeline", "v8", "blink.user_timing", "disabled-by-default-devtools.timeline", "toplevel"] });
    const value = await action();
    const data = await browser.stopTracing();
    fs.writeFileSync(path.join(out, `${perfLabel}-${viewport.name}-${name}.trace.json`), data);
    const events = JSON.parse(data.toString()).traceEvents as { name: string; dur?: number; args?: { data?: { url?: string } } }[];
    const sum = (name: string) => events.filter(e => e.name === name).reduce((s, e) => s + (e.dur ?? 0) / 1000, 0);
    const tasks = events.filter(e => e.name === "RunTask" && (e.dur ?? 0) >= 50_000);
    result[name] = { value, trace: { longTasks: tasks.length, longTaskMs: tasks.reduce((s,e) => s + e.dur! / 1000, 0), blockingMs: tasks.reduce((s,e) => s + e.dur! / 1000 - 50, 0), evaluateScriptMs: sum("EvaluateScript"), evaluateModuleMs: sum("v8.evaluateModule"), compileMs: sum("v8.compile"), layoutMs: sum("Layout"), paintMs: sum("Paint"), demoModuleEvalMs: sum("v8.evaluateModule") } };
    fs.writeFileSync(path.join(out, `${perfLabel}-${viewport.name}.json`), JSON.stringify(result, null, 2));
    console.log(`${perfLabel}-${viewport.name} ${name}: ${JSON.stringify(result[name])}`);
  }
  async function earlyTab(lang = "en") {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pattern = "**/demo.js";
    await page.route(pattern, async route => { await gate; await route.continue(); });
    try {
      await page.goto(`${base}?lang=${lang}`, { waitUntil: "domcontentloaded" });
      await page.locator(".live-open").scrollIntoViewIfNeeded();
      await page.locator(".live-open iframe").waitFor({ state: "attached" });
      const initial = await page.locator(".live-open iframe").getAttribute("src");
      if (!initial?.includes("view=conversation")) throw new Error("early-tab case did not start on the default view");
      await page.locator('.sec-open [data-view="search"]').click();
      release();
      const frame = await frameOf(page, ".live-open");
      await frame.waitForSelector("[data-search-result]");
      const results = await frame.locator("[data-search-result]").count();
      if (results !== 3) throw new Error(`early ${lang} Search rendered ${results} results`);
      return { lang, selectedBeforeScriptLoad: "search", results };
    } finally { release(); await page.unroute(pattern); }
  }
  async function searchFailure() {
    const frame = await frameOf(page, ".live-open");
    await frame.evaluate(() => {
      const original = window.fetch;
      Object.assign(window, { restoreSearch: () => { window.fetch = original; } });
      window.fetch = (async (...args: Parameters<typeof fetch>) => {
        const response = await original(...args);
        if (String(args[0]).includes("/api/search/transcripts")) {
          return Response.json({ ...await response.json(), items: [], total: 0 });
        }
        return response;
      }) as typeof fetch;
    });
    await page.locator('.sec-open [data-view="conversation"]').click();
    await frameOf(page, ".live-open");
    await page.evaluate(() => { (window as unknown as PerfWindow).perfRecords.length = 0; });
    await page.locator('.sec-open [data-view="search"]').click();
    await page.locator(".live-open .demo-retry").waitFor();
    const falseAck = await page.evaluate(() => (window as unknown as PerfWindow).perfRecords.some((r) => r.type === "view-ack" && r.view === "search"));
    if (falseAck || await frame.locator("[data-search-result]").count()) throw new Error("empty Search was acknowledged ready");
    await page.locator(".live-open").screenshot({ path: path.join(out, `${perfLabel}-${viewport.name}-search-retry.png`) });
    await frame.evaluate(() => (window as unknown as PerfWindow).restoreSearch());
    await page.locator(".live-open .demo-retry").click();
    const recovered = await frameOf(page, ".live-open");
    if (recovered !== frame || await recovered.locator("[data-search-result]").count() !== 3) throw new Error("retry did not recover Search in place");
    return { falseAcknowledgements: 0, recoveredResults: 3, sameFrame: true };
  }
  try {
    if (process.argv.includes("--search-failure-only")) {
      await page.goto(`${base}?lang=uk`, { waitUntil: "load" });
      await page.locator(".live-open").scrollIntoViewIfNeeded();
      await trace("search-failure", searchFailure);
      if (errors.length) throw new Error(errors.join("\n"));
      return;
    }
    if (process.argv.includes("--early-tab-only")) {
      await trace("early-tab", earlyTab);
      return;
    }
    await trace("load", async () => {
      await page.goto(`${base}?lang=en`, { waitUntil: "load" });
      await page.waitForSelector(".hero .cinema");
      const readyMs = await page.evaluate(() => performance.now());
      await page.waitForTimeout(700);
      return page.evaluate((readyMs) => ({ readyMs, navigation: performance.getEntriesByType("navigation")[0]?.toJSON(), records: (window as unknown as PerfWindow).perfRecords }), readyMs);
    });
    await page.screenshot({ path: path.join(out, `${perfLabel}-${viewport.name}-loaded.png`) });
    if (process.argv.includes("--load-only")) return;
    await trace("tabs", async () => {
      await page.locator(".live-open").scrollIntoViewIfNeeded();
      await frameOf(page, ".live-open");
      const rows = [];
      for (const view of ["search", "accounts", "overview", "conversation"]) {
        const start = Date.now();
        await page.locator(`.sec-open [data-view="${view}"]`).click();
        await page.waitForFunction(() => !document.querySelector(".live-open[data-busy]"));
        const frame = await frameOf(page, ".live-open");
        if (perfLabel === "after" && !viewport.phone && view !== "conversation") {
          await frame.waitForFunction(() => !document.querySelector("[data-reader-close]"));
        }
        if (view === "search") {
          await frame.waitForSelector("[data-search-result]");
          if (await frame.locator("[data-search-result]").count() !== 3) throw new Error("Search must show three results");
        }
        if (view === "accounts") await frame.waitForFunction(() => document.body.innerText.replace(/\s+/g, " ").includes("Max"));
        rows.push({ view, visibleMs: Date.now() - start });
        if (perfLabel === "after") await page.locator(".live-open").screenshot({ path: path.join(out, `${perfLabel}-${viewport.name}-${view}.png`) });
      }
      return rows;
    });
    await trace("language", async () => {
      for (const selector of [".live-run", ".live-open", ".live-phone"]) {
        await page.locator(selector).scrollIntoViewIfNeeded();
        await frameOf(page, selector);
      }
      const rows = [];
      for (const [index, lang] of ["uk", "en", "uk", "en", "uk", "en"].entries()) {
        const top = index < 4 ? 0 : 800;
        await page.evaluate(top => window.scrollTo({ top, behavior: "instant" }), top);
        await page.waitForTimeout(600);
        const before = await page.evaluate(() => scrollY);
        if (top === 0) await page.locator(`button[data-lang="${lang}"]`).click();
        else await page.locator(`button[data-lang="${lang}"]`).evaluate((button: HTMLButtonElement) => button.click());
        await page.waitForTimeout(7000);
        const after = await page.evaluate(() => scrollY);
        rows.push({ lang, before, after, delta: after - before });
        if (perfLabel === "after") {
          await page.locator(".live-open").scrollIntoViewIfNeeded();
          const frame = await frameOf(page, ".live-open");
          // The latest of several quick tab choices must win without a reload.
          await page.evaluate(() => {
            for (const view of ["accounts", "overview", "search"]) document.querySelector<HTMLButtonElement>(`.sec-open [data-view="${view}"]`)!.click();
          });
          const selected = await frameOf(page, ".live-open");
          if (selected !== frame || await selected.locator("[data-search-result]").count() !== 3) throw new Error(`Search failed after switching to ${lang}`);
        }
      }
      return rows;
    });
    result.frames = await Promise.all(page.frames().map(async frame => ({ url: frame.url(), records: await frame.evaluate(() => (window as unknown as PerfWindow).perfRecords) })));
    const acknowledgements = await page.evaluate(() => (window as unknown as PerfWindow).perfRecords.filter((r) => r.type === "view-ack"));
    result.acknowledgements = acknowledgements;
    if (perfLabel === "after" && acknowledgements.some((r) =>
      (r.view === "search" && r.results !== 3) || (r.phone && r.view === "conversation" && r.screen !== "chat"))) {
      fs.writeFileSync(path.join(out, `${perfLabel}-${viewport.name}-invalid-ack.json`), JSON.stringify(acknowledgements, null, 2));
      throw new Error("demo acknowledged a view before its content rendered");
    }
    await page.screenshot({ path: path.join(out, `${perfLabel}-${viewport.name}-language.png`) });
    if (perfLabel === "after") {
      await trace("early-tab", () => earlyTab("en"));
      await trace("early-tab-uk", () => earlyTab("uk"));
      await trace("search-failure", searchFailure);
    }
    fs.writeFileSync(path.join(out, `${perfLabel}-${viewport.name}.json`), JSON.stringify(result, null, 2));
    console.log(`${perfLabel}-${viewport.name}: complete`);
    if (perfLabel === "after" && (result.language as { value: { delta: number }[] }).value.some((row) => Math.abs(row.delta) > 2)) throw new Error("language switch moved the page");
    if (errors.length) throw new Error(errors.join("\n"));
  } catch (error) {
    await page.screenshot({ path: path.join(out, `${perfLabel}-${viewport.name}-failure.png`) });
    const frames = await Promise.all(page.frames().map(async frame => frame.evaluate(() => ({
      url: location.href, hash: location.hash, screen: document.querySelector("[data-mobile2-screen]")?.getAttribute("data-mobile2-screen"),
      search: document.querySelector<HTMLInputElement>("[data-search-input]")?.value,
      results: document.querySelectorAll("[data-search-result]").length, records: (window as unknown as PerfWindow).perfRecords,
    })).catch(() => null)));
    fs.writeFileSync(path.join(out, `${perfLabel}-${viewport.name}-failure.json`), JSON.stringify({ error: String(error), frames }, null, 2));
    throw error;
  } finally { await context.close(); }
}
if (perfLabel) {
  try {
    for (const viewport of VIEWPORTS) if (!only || only === `en-${viewport.name}`) await performanceCase(viewport);
  } finally { await browser.close(); server.stop(true); }
  process.exit(0);
}

/* The hero's film: the `--check-film` checks. */
/* The page with nothing clicked: a fresh context, so no cache can hide a request. */
async function filmPage(viewport: (typeof VIEWPORTS)[number], lang: Locale, reducedMotion: "reduce" | "no-preference" = "no-preference") {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, colorScheme, reducedMotion,
    ...(viewport.phone ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(`${base}?lang=${lang}`, { waitUntil: "load" });
  await page.waitForSelector(".hero .cinema");
  return { context, page, errors };
}

async function filmCase(viewport: (typeof VIEWPORTS)[number], lang: Locale, failures: string[]) {
  const key = `${lang}-${viewport.name}`;
  const fail = (text: string) => failures.push(`${key}: ${text}`);
  const result: Record<string, unknown> = {};
  mediaLog.length = 0;
  const { context, page, errors } = await filmPage(viewport, lang);
  try {
    const data = await filmData(page);
    const film = data[lang];
    /* Nothing of the film before a click: on load, through a scroll down the whole page and back. */
    await settle(page, 1500);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < height; y += viewport.height) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      await settle(page, 120);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page, 1500);
    result.beforeClick = { filmRequests: filmRequests().length, filmBytes: filmBytes(), captionBytes: mediaLog.filter((entry) => entry.path.endsWith(".vtt")).reduce((sum, entry) => sum + entry.bytes, 0) };
    if (filmRequests().length) fail(`the film was requested before a click: ${JSON.stringify(filmRequests())}`);
    const idle = await filmState(page);
    if (!idle.poster || !idle.paused || idle.src) fail(`the poster does not stand on load: ${JSON.stringify(idle)}`);
    await page.locator(".hero .cinema").screenshot({ path: path.join(out, `film-${key}-poster.png`) });

    if (!film.src) {
      /* A build without films: the poster, no Watch button, the chapters' narration readable and their buttons off. */
      const off = await page.evaluate(() => ({
        marked: document.querySelector(".hero [data-film]")!.hasAttribute("data-no-film"),
        disabled: [...document.querySelectorAll<HTMLButtonElement>("#chapters [data-chapter]")].every((button) => button.disabled),
        narration: [...document.querySelectorAll("#chapters li p")].every((text) => text.textContent!.trim().length > 0),
      }));
      result.noFilm = { ...off, watch: idle.watch };
      if (!off.marked || !off.disabled || !off.narration || idle.watch) fail(`a build without films shows a player: ${JSON.stringify(result.noFilm)}`);
      await page.locator(".hero .toggle").click();
      await settle(page, 300);
      await page.locator(".hero").screenshot({ path: path.join(out, `film-${key}-no-film-chapters.png`) });
      if (errors.length) fail(`page errors ${errors.join("; ")}`);
      return result;
    }

    /* A click plays it from the start, with sound and captions on. */
    await page.locator(".hero .watch").click();
    await playing(page);
    await settle(page, 2500);
    const started = await filmState(page);
    result.started = started;
    if (started.muted || started.volume === 0) fail("the film plays muted");
    if (started.captions !== lang) fail(`captions are not on in ${lang}: ${started.captions || "none"}`);
    if (started.src !== film.src) fail(`the film is ${started.src}, expected ${film.src}`);
    if (started.poster || started.watch || !started.controls) fail(`the player did not replace the poster: ${JSON.stringify(started)}`);
    if (started.time > 6) fail(`Watch started at ${started.time}s`);

    /* A chapter seeks the film, through a byte range when the browser asks for one. */
    await page.locator(".hero .toggle").click();
    if (!(await filmState(page)).paused) fail("opening the chapter list left the film playing");
    const chapter = 5;
    await page.locator(`#chapters [data-chapter="${chapter}"]`).click();
    await playing(page);
    const sought = await filmState(page);
    result.chapter = { chapter, start: film.chapters[chapter], time: sought.time };
    if (Math.abs(sought.time - film.chapters[chapter]!) > 2) fail(`chapter ${chapter + 1} played from ${sought.time}s, its start is ${film.chapters[chapter]}s`);
    const ranged = await page.evaluate(async (src) => {
      const response = await fetch(src, { headers: { Range: "bytes=1000000-1000999" } });
      return { status: response.status, range: response.headers.get("Content-Range"), bytes: (await response.arrayBuffer()).byteLength };
    }, film.src);
    result.rangeFetch = ranged;
    if (ranged.status !== 206 || ranged.bytes !== 1000) fail(`a byte range of the film answered ${JSON.stringify(ranged)}`);

    /* Space on the focused player pauses it and plays it again. */
    await page.locator(".hero video").focus();
    await page.keyboard.press("Space");
    await settle(page, 400);
    const pausedByKey = (await filmState(page)).paused;
    await page.keyboard.press("Space");
    await settle(page, 600);
    const resumedByKey = !(await filmState(page)).paused;
    result.keyboard = { pausedByKey, resumedByKey };
    if (!pausedByKey || !resumedByKey) fail(`Space on the player: paused ${pausedByKey}, resumed ${resumedByKey}`);

    /* Full screen, with captions still on. */
    await page.locator(".hero video").dblclick();
    await page.waitForFunction(() => document.fullscreenElement !== null, undefined, { timeout: 5000 }).catch(() => undefined);
    const full = await page.evaluate(() => ({ element: document.fullscreenElement?.tagName ?? null, captions: [...document.querySelector<HTMLVideoElement>(".hero video")!.textTracks].some((track) => track.mode === "showing") }));
    result.fullscreen = full;
    if (full.element !== "VIDEO" || !full.captions) fail(`full screen: ${JSON.stringify(full)}`);
    if (full.element) {
      await page.screenshot({ path: path.join(out, `film-${key}-fullscreen.png`) });
      await page.evaluate(() => document.exitFullscreen());
      await page.waitForFunction(() => document.fullscreenElement === null, undefined, { timeout: 5000 });
    }

    /* The end, then a replay from the player's own control. */
    await page.evaluate(() => { const video = document.querySelector<HTMLVideoElement>(".hero video")!; video.currentTime = video.duration - 1; });
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>(".hero video")!.ended, undefined, { timeout: 15_000 });
    await settle(page, 400);
    await page.locator(".hero .cinema").screenshot({ path: path.join(out, `film-${key}-ended.png`) });
    await page.locator(".hero video").focus();
    await page.keyboard.press("Space");
    await playing(page);
    const replay = await filmState(page);
    result.replay = { time: replay.time, paused: replay.paused };
    if (replay.paused || replay.time > 5) fail(`no replay after the end: ${JSON.stringify(result.replay)}`);

    /* Another language swaps the film, its captions and chapter times, and stands the poster again. */
    const other: Locale = lang === "en" ? "uk" : "en";
    await page.locator(`[data-lang="${other}"]`).first().click();
    await settle(page, 600);
    const switched = await page.evaluate(() => {
      const video = document.querySelector<HTMLVideoElement>(".hero video")!;
      const track = video.querySelector("track")!;
      return { src: video.getAttribute("src"), paused: video.paused, srclang: track.srclang, captions: track.getAttribute("src"), times: [...document.querySelectorAll("#chapters time")].map((time) => time.getAttribute("datetime")) };
    });
    result.switched = switched;
    const expected = data[other];
    if (switched.src || !switched.paused) fail(`the ${lang} film kept playing after the switch to ${other}`);
    if (switched.srclang !== other || switched.captions !== expected.captions) fail(`captions after the switch: ${switched.srclang} ${switched.captions}`);
    if (switched.times.join() !== expected.chapters.map((start) => `PT${start}S`).join()) fail(`chapter times after the switch: ${switched.times.join()}`);
    /* Enter on the Watch button starts it from the keyboard. */
    await page.locator(".hero .watch").focus();
    await page.keyboard.press("Enter");
    await playing(page);
    const swapped = await filmState(page);
    if (swapped.src !== expected.src || swapped.captions !== other) fail(`after the switch the film is ${swapped.src} with ${swapped.captions} captions`);
    result.mediaRequests = mediaLog.map((entry) => ({ ...entry }));
    result.rangedByPlayer = mediaLog.some((entry) => entry.path.endsWith(".mp4") && entry.status === 206 && !/^bytes=0-/.test(entry.range ?? ""));
    if (errors.length) fail(`page errors ${errors.join("; ")}`);
    return result;
  } finally {
    await context.close();
  }
}

/* A film that does not load: the alert says so in the page's language, the
   poster and Watch stand, and Watch plays it once the file answers again. */
async function filmFailure(viewport: (typeof VIEWPORTS)[number], lang: Locale, failures: string[]) {
  const key = `${lang}-${viewport.name} failed load`;
  const fail = (text: string) => failures.push(`${key}: ${text}`);
  const { context, page, errors } = await filmPage(viewport, lang);
  try {
    if (!(await filmData(page))[lang].src) return { skipped: "a build without films" };
    const missing = (route: import("playwright-core").Route) => route.fulfill({ status: 404, body: "not found" });
    await page.route("**/media/*.mp4", missing);
    await page.locator(".hero .watch").click();
    await page.waitForFunction(() => (document.querySelector("[data-film-error]")?.textContent ?? "") !== "", undefined, { timeout: 15_000 })
      .catch(() => fail("no alert after the film failed to load"));
    const seen = await page.evaluate(() => {
      const alert = document.querySelector<HTMLElement>("[data-film-error]")!;
      const range = document.createRange();
      range.selectNodeContents(alert);
      const lines = [...range.getClientRects()];
      const cinema = document.querySelector(".hero .cinema")!.getBoundingClientRect();
      const strings = (window as unknown as { DLG: { copy: { strings: Record<string, Record<string, string>> } } }).DLG.copy.strings;
      return {
        text: alert.textContent, expected: strings[document.documentElement.lang]!["player.error"], role: alert.getAttribute("role"),
        whole: lines.length > 0 && lines.every((line) => line.left >= cinema.left && line.right <= cinema.right && line.top >= cinema.top && line.bottom <= cinema.bottom && line.right <= innerWidth),
        poster: !document.querySelector<HTMLElement>(".hero .poster")!.hidden,
        watch: !document.querySelector<HTMLButtonElement>(".hero .watch")!.hidden,
      };
    });
    if (seen.text !== seen.expected || seen.role !== "alert") fail(`the alert reads ${JSON.stringify(seen.text)} as ${seen.role}, expected ${JSON.stringify(seen.expected)}`);
    if (!seen.whole) fail("the alert's text runs out of the film's box or the window");
    if (!seen.poster || !seen.watch) fail(`the poster or Watch did not come back: ${JSON.stringify(seen)}`);
    await page.locator(".hero .cinema").scrollIntoViewIfNeeded();
    await page.locator(".hero .cinema").screenshot({ path: path.join(out, `film-${lang}-${viewport.name}-failed.png`) });
    await page.unroute("**/media/*.mp4", missing);
    await page.locator(".hero .watch").click();
    await playing(page);
    const cleared = await page.evaluate(() => document.querySelector("[data-film-error]")!.textContent);
    if (cleared) fail(`the alert stayed after the film played: ${JSON.stringify(cleared)}`);
    if (errors.filter((error) => !/404|Failed to load resource/.test(error)).length) fail(`page errors ${errors.join("; ")}`);
    return { ...seen, retried: true };
  } finally {
    await context.close();
  }
}

/* Under reduced motion nothing starts on its own and nothing in the hero moves. */
async function filmStill(viewport: (typeof VIEWPORTS)[number], lang: Locale, failures: string[]) {
  mediaLog.length = 0;
  const { context, page, errors } = await filmPage(viewport, lang, "reduce");
  try {
    await settle(page, 3000);
    const still = await page.evaluate(() => ({
      paused: document.querySelector<HTMLVideoElement>(".hero video")!.paused,
      running: document.getAnimations().filter((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        return animation.playState === "running" && !!target?.closest(".hero");
      }).length,
    }));
    if (!still.paused || still.running || filmRequests().length) failures.push(`${lang}-${viewport.name} reduced motion: ${JSON.stringify({ ...still, filmRequests: filmRequests().length })}`);
    if (errors.length) failures.push(`${lang}-${viewport.name} reduced motion: page errors ${errors.join("; ")}`);
    return { ...still, filmRequests: filmRequests().length };
  } finally {
    await context.close();
  }
}

if (process.argv.includes("--check-film")) {
  const failures: string[] = [];
  const result: Record<string, unknown> = { url: base, browser: browser.version() };
  try {
    for (const lang of ["en", "uk"] as Locale[]) {
      for (const viewport of VIEWPORTS) {
        const key = `${lang}-${viewport.name}`;
        if (only && only !== key) continue;
        result[key] = await filmCase(viewport, lang, failures);
        result[`${key}-reduced-motion`] = await filmStill(viewport, lang, failures);
        result[`${key}-failed-load`] = await filmFailure(viewport, lang, failures);
        console.log(`${key}: ${JSON.stringify(result[key])}`);
      }
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
  result.failures = failures;
  fs.writeFileSync(path.join(out, "film-check.json"), `${JSON.stringify(result, null, 2)}\n`);
  for (const failure of failures) console.error(failure);
  const withoutFilm = Object.values(result).some((entry) => typeof entry === "object" && entry !== null && "noFilm" in entry);
  const held = withoutFilm
    ? "a build without films: the poster stands with no player, the chapters read and nothing loads"
    : "the film holds: nothing loads before a click, it plays with sound and captions, seeks, replays, goes full screen, follows the language and says when it cannot load";
  console.log(failures.length ? `${failures.length} failure(s)` : `${held}; renders in ${out}`);
  process.exit(failures.length ? 1 : 0);
}
for (const lang of ["en", "uk"] as Locale[]) {
  for (const viewport of VIEWPORTS) {
    const key = `${lang}-${viewport.name}`;
    if (only && only !== key) continue;
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, colorScheme,
      ...(viewport.phone ? { hasTouch: true, isMobile: true } : {}),
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}?lang=${lang}`);
    await page.waitForSelector(".hero .cinema");
    await settle(page, 2500);
    await page.screenshot({ path: path.join(out, `${key}-first-screen.png`) });

    /* Walk down so every frame loads, then take the page whole. */
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < height; y += viewport.height / 2) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      await settle(page, 150);
    }
    for (const selector of LIVE_FRAMES) {
      // Keep the lazy frame visible while its initial view renders.
      await page.locator(selector).scrollIntoViewIfNeeded();
      await frameOf(page, selector);
    }
    await settle(page, 3000);

    await shoot(page, ".mast", `${key}-0-header.png`);
    await shoot(page, ".hero", `${key}-1-hero.png`);
    await shoot(page, ".merge", `${key}-1a-merge.png`);
    await page.locator(".merge details").evaluate((item) => { (item as HTMLDetailsElement).open = true; });
    await shoot(page, ".merge", `${key}-1a-merge-compare.png`);
    await page.locator(".merge details").evaluate((item) => { (item as HTMLDetailsElement).open = false; });
    await shoot(page, ".interface", `${key}-1b-board.png`);
    await shoot(page, ".sec-run", `${key}-2-run.png`);
    await shoot(page, ".sec-auto", `${key}-2a-auto.png`);
    await shoot(page, ".sec-mem", `${key}-2b-mem.png`);
    await shoot(page, ".sec-open", `${key}-3-open.png`);
    await shoot(page, ".sec-use", `${key}-3a-use.png`);
    await shoot(page, ".sec-reach", `${key}-4-reach.png`);
    /* Every answer open, each measured from its text so a fractional cut shows. */
    await page.locator(".sec-faq details").evaluateAll((items) => { for (const item of items) (item as HTMLDetailsElement).open = true; });
    await settle(page, 300);
    const faq = await page.locator(".sec-faq details > p").evaluateAll((answers) => answers.map((answer) => {
      const range = document.createRange();
      range.selectNodeContents(answer);
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
      const box = answer.getBoundingClientRect();
      return {
        key: answer.getAttribute("data-i18n"),
        overflowX: answer.scrollWidth - answer.clientWidth,
        overflowY: answer.scrollHeight - answer.clientHeight,
        cut: rects.some((rect) => rect.left < Math.max(0, box.left) - 0.5 || rect.right > Math.min(document.documentElement.clientWidth, box.right) + 0.5),
      };
    }));
    await shoot(page, ".sec-faq", `${key}-5-faq.png`);
    await page.locator(".sec-faq details").evaluateAll((items) => { for (const item of items) (item as HTMLDetailsElement).open = false; });
    await shoot(page, ".start", `${key}-6-install.png`);
    await shoot(page, ".band", `${key}-7-footer.png`);

    /* The other faces of each frame, through the page's own tabs. */
    const tab = async (selector: string, settleMs: number, file: string, target: string) => {
      await page.locator(selector).first().click();
      await page.waitForFunction(() => !document.querySelector(".live[data-busy]"), undefined, { timeout: 20_000 });
      await settle(page, settleMs);
      /* A view that never became ready leaves the frame's retry button; a picture of it is no render. */
      if (await page.locator(".demo-retry").count()) throw new Error(`navigation failed after ${selector}`);
      await shoot(page, target, file);
    };
    await tab('.sec-run [data-view="decision"]', 2200, `${key}-2-run-decision.png`, ".sec-run .stage-wrap");
    await tab('.sec-auto [data-view="decisions"]', 2200, `${key}-2a-auto-decisions.png`, viewport.phone ? ".live-auto" : ".sec-auto");
    await tab('.sec-mem [data-view="curator"]', 2200, `${key}-2b-mem-curator.png`, ".sec-mem .stage-wrap");
    for (const view of ["search", "accounts", "overview"]) {
      await tab(`.sec-open [data-view="${view}"]`, 2600, `${key}-3-open-${view}.png`, viewport.phone ? ".live-open" : ".sec-open");
    }
    await tab('.sec-use [data-view="task"]', 2200, `${key}-3a-use-task.png`, ".sec-use .stage-wrap");
    /* The phone has no limit history, so its tab is hidden there. */
    if (!viewport.phone) await tab('.sec-use [data-view="history"]', 2200, `${key}-3a-use-history.png`, ".sec-use .stage-wrap");
    await tab('.seg-phone [data-view="decision"]', 1800, `${key}-4-reach-decision.png`, ".reach-art");
    await tab('.seg-phone [data-view="reports"]', 1800, `${key}-4-reach-reports.png`, ".reach-art");

    /* The page whole, every frame loaded: each is brought into view first so it renders. */
    for (const selector of LIVE_FRAMES) {
      await page.locator(selector).scrollIntoViewIfNeeded();
      await settle(page, 700);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page, 500);
    await page.screenshot({ path: path.join(out, `${key}-full.png`), fullPage: true });

    /* The legacy install and the giggle. */
    await page.locator(".start .legacy-link").click();
    await settle(page, 1200);
    await shoot(page, ".start .band-inner", `${key}-legacy.png`);

    /* The film: its chapter list, then playing, paused on a caption and at its end. */
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator(".hero .toggle").click();
    await settle(page, 300);
    await shoot(page, ".hero", `${key}-film-chapters.png`);
    await page.locator(".hero .toggle").click();
    const film = (await filmData(page))[lang];
    if (film.src) {
      await page.locator(".hero .watch").click();
      await playing(page);
      await page.evaluate((at) => { document.querySelector<HTMLVideoElement>(".hero video")!.currentTime = at; }, film.chapters[1]! + 4);
      await settle(page, 2500);
      await shoot(page, ".hero .cinema", `${key}-film-playing.png`);
      await page.evaluate(() => document.querySelector<HTMLVideoElement>(".hero video")!.pause());
      await page.mouse.move(0, 0);
      await settle(page, 3500);
      await shoot(page, ".hero .cinema", `${key}-film-paused.png`);
      await page.evaluate(() => { const video = document.querySelector<HTMLVideoElement>(".hero video")!; video.currentTime = video.duration - 1; return video.play(); });
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>(".hero video")!.ended, undefined, { timeout: 15_000 });
      await settle(page, 400);
      await shoot(page, ".hero .cinema", `${key}-film-ended.png`);
    }

    /* What every frame asked and the demo did not answer, by frame, through all the views above. */
    const unanswered: Record<string, string[]> = {};
    for (const handle of await page.locator(".live iframe").elementHandles()) {
      const id = await handle.evaluate((iframe) => (iframe as Element).closest<HTMLElement>(".live")!.dataset.live!);
      const asked = await (await handle.contentFrame())?.evaluate(() => (window as unknown as { demoUnanswered?: string[] }).demoUnanswered ?? []) ?? [];
      if (asked.length) unanswered[id] = [...new Set([...(unanswered[id] ?? []), ...asked])];
    }
    report[key] = {
      errors,
      unanswered,
      faq,
      overflowX: await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
    await context.close();
    console.log(`${key}: done`);
  }
}

fs.writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
await browser.close();
server.stop(true);
console.log(`renders in ${out}`);
