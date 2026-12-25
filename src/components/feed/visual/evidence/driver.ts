import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";

import { DIAGRAM_FRAME_BASE, DIAGRAM_LIMITS } from "@/diagram-frame/protocol";
import { translate } from "@/lib/i18n";
import { openFixture, serveEvidenceFixture } from "@/components/kanban/issue1695BrowserHarness";

import { componentSpans } from "@/lib/visual/componentSpans";

import { HIDDEN_SIZE, HUGE_NODES, REPEATED_NAMES } from "./repeatedNames";
import { examples, laneSchema, REAL_TEXT, sequence, stateDiagram, type Engine, type Lang } from "./examples";

/*
 * What the conversation-window driver runs for the visual components of an
 * assistant's answer (one `describe` block in
 * conversationWindow.browser.test.tsx). It serves feed.fixture.tsx with the
 * diagram frame's renderer assets, takes the numbered frames and makes the
 * measurements sections 3 and 6 of docs/investigations/intelligent-ui.md
 * name. Everything it writes goes under `out`; `visual-measurements.json` there is
 * the source of the numbers in docs/design/intelligent-ui/README.md.
 */

const DIR = "src/components/feed/visual/evidence";
const WIDTHS = [320, 390, 768, 1440] as const;
/** One width between each named pair: the same checks in two looks, so nothing breaks between the sizes that were asked for. */
const BETWEEN = [560, 1024] as const;
/** The widths that are a finger's screen. */
const PHONES: readonly number[] = [320, 390];
const THEMES = ["light", "dark"] as const;
const LANGS: Lang[] = ["uk", "en"];
const NOW = new Date("2026-11-30T16:45:00Z");
/** The feed's own scroller. */
const FEED = "[data-tail-lines-start]";
const HEIGHTS: Record<number, number> = { 320: 568, 390: 844, 768: 1024, 1024: 768 };
const viewport = (width: number) => ({ width, height: HEIGHTS[width] ?? 900 });
/** Every frame of this block is named beside the other frames of the timeline. */
const PREFIX = "visual-";
/** Runs the jobs a few at a time: each is a page of its own. */
async function pool<T>(jobs: readonly T[], run: (job: T) => Promise<void>, size = 4): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => { while (next < jobs.length) await run(jobs[next++]!); }));
}
const MARKER = "llv_marker=1";

/** The header a credentialed request would carry beside a cookie. */
const CREDENTIAL_HEADER = "Authorization";
interface AssetRequest { name: string; origin: string | null; cookie: string | null; credentialed: boolean; at: number }

export interface VisualEvidenceServer {
  base: string;
  manifest: { files: { name: string; bytes: number; gzip: number }[]; totalBytes: number; totalGzip: number; elk: { stubbed: boolean; filesMentioningElkWorker: string[] } };
  assets: AssetRequest[];
  beacons: string[];
  control: AssetRequest[];
  /** Serve the renderer entry with its counting getter renamed (acceptance case 14, "a getter made unreadable"). */
  breakGetter: (on: boolean) => void;
  stop: () => void;
}

export async function serveVisualEvidence(out: string): Promise<VisualEvidenceServer> {
  fs.mkdirSync(out, { recursive: true });
  const frameDir = path.join(out, "diagram-frame");
  /* Built in its own process, like the fixture bundle. */
  const built = Bun.spawnSync([process.execPath, path.resolve("scripts/build-diagram-frame.ts"), frameDir], { stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`diagram frame build failed: ${built.stderr.toString()}${built.stdout.toString()}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(frameDir, "manifest.json"), "utf8")) as VisualEvidenceServer["manifest"];
  const postcss = (await import("postcss")).default;
  const tailwind = (await import("@tailwindcss/postcss")).default;
  const css = await postcss([tailwind()]).process(fs.readFileSync(`${DIR}/fixture.css`, "utf8"), { from: path.resolve(`${DIR}/fixture.css`) });
  const assets: AssetRequest[] = [];
  const beacons: string[] = [];
  const control: AssetRequest[] = [];
  let broken = false;
  const seen = (request: Request, name: string): AssetRequest => ({
    name, origin: request.headers.get("origin"), cookie: request.headers.get("cookie"), credentialed: request.headers.has(CREDENTIAL_HEADER), at: Date.now(),
  });
  const responses: Record<string, unknown> = {
    "/style.css": () => new Response(css.css, { headers: { "content-type": "text/css" } }),
    /* The known-bad control: a classic script fetched from a sandboxed frame. */
    "/control.js": (request: Request) => {
      control.push(seen(request, "control.js"));
      return new Response("/* control */", { headers: { "content-type": "text/javascript", "access-control-allow-origin": "*" } });
    },
  };
  /* Public build files: anonymous CORS, no credentials header. */
  const headers = { "content-type": "text/javascript", "access-control-allow-origin": "*" };
  for (const file of manifest.files) {
    responses[`${DIAGRAM_FRAME_BASE}${file.name}`] = (request: Request) => {
      assets.push(seen(request, file.name));
      if (broken && file.name === "renderer.js") {
        const source = fs.readFileSync(path.join(frameDir, file.name), "utf8");
        return new Response(source.replaceAll('"getData"', '"getDataRenamed"').replaceAll('"getMessages"', '"getMessagesRenamed"'), { headers });
      }
      return new Response(Bun.file(path.join(frameDir, file.name)), { headers });
    };
  }
  for (let n = 1; n <= 9; n++) for (const ext of ["png", "css", "js"]) {
    responses[`/beacon/${n}.${ext}`] = () => { beacons.push(`${n}.${ext}`); return new Response("", { status: 204 }); };
  }
  const served = await serveEvidenceFixture(path.join(out, "bundle"), `${DIR}/feed.fixture.tsx`, responses);
  return { base: served.base, manifest, assets, beacons, control, breakGetter: (on) => { broken = on; }, stop: served.stop };
}

type Opened = { context: BrowserContext; page: Page; pageErrors: string[]; requests: { url: string; at: number }[] };

async function open(browser: Browser, server: VisualEvidenceServer, query: string, width: number, theme: "light" | "dark", lang: Lang, cookie = false): Promise<Opened> {
  const phone = PHONES.includes(width);
  const opened = await openFixture(browser, "about:blank", viewport(width), theme, lang, "reduce", phone, 1, NOW);
  const requests: Opened["requests"] = [];
  opened.context.on("request", (request) => requests.push({ url: request.url(), at: Date.now() }));
  if (cookie) {
    const { hostname } = new URL(server.base);
    await opened.context.addCookies([{ name: "llv_marker", value: "1", domain: hostname, path: "/", sameSite: "None", secure: true }]);
  }
  await opened.page.goto(`${server.base}?${query}&lang=${lang}&theme=${theme}`);
  await opened.page.waitForSelector("body[data-proto-ready]", { timeout: 180_000, state: "attached" });
  await opened.page.evaluate(() => document.fonts.ready);
  return { ...opened, requests };
}

/** Wait until no diagram near the screen is still queued and no component chunk is loading. */
async function settled(page: Page, timeout = 60_000): Promise<void> {
  await page.waitForFunction(() => {
    if (document.querySelector("[data-feed-component-reserved]")) return false;
    for (const element of document.querySelectorAll('[data-diagram-state="queued"]')) {
      const box = element.getBoundingClientRect();
      if (box.bottom > 0 && box.top < innerHeight) return false;
    }
    for (const image of document.querySelectorAll<HTMLImageElement>("[data-feed-component=diagram] img")) if (!image.complete || !image.naturalWidth) return false;
    return true;
  }, undefined, { timeout });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

const trace = (page: Page) => page.evaluate(() => (window as unknown as { llvVisual: { trace: () => { at: number; event: string; source: number; ms?: number; detail?: string }[] } }).llvVisual.trace());
const show = (page: Page, turns: { ask: string; answer: string | null }[]) =>
  page.evaluate((list) => (window as unknown as { llvVisual: { show: (turns: unknown) => void } }).llvVisual.show(list), turns);
const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";

/* ---------- frames ---------- */

/** What a frame can be about: a component, an open block, a block shown as its source with the reason, a sortable table. */
const SUBJECTS = "[data-feed-component], [data-feed-component-open], [data-feed-component-failed], [data-md-table]";
/** The height a chart keeps from its open fence to its drawing (`RESERVED_HEIGHT.chart`). */
const CHART_HEIGHT = 300;
/** The smallest scale a diagram is shown at: 13 px labels at 11 px (`DIAGRAM_LABEL_FLOOR`). */
const LABEL_FLOOR = 11 / 13;

/** What a frame is checked for, read from the page. `phone` asks for finger-sized targets. */
async function reading(page: Page, phone: boolean) {
  return page.evaluate(([SUBJECTS, phone]) => {
    const within = (box: DOMRect, outer: DOMRect) => box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5 && box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5;
    const meets = (a: DOMRect, b: DOMRect) => a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
    const textRects = (node: Node) => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0); };
    const feed = document.querySelector<HTMLElement>("[data-tail-lines-start]")!.getBoundingClientRect();
    const kindOf = (subject: Element) => subject.getAttribute("data-feed-component")
      ?? (subject.hasAttribute("data-md-table") ? "table" : subject.hasAttribute("data-feed-component-failed") ? `source:${subject.getAttribute("data-component-failure")}` : `open:${subject.getAttribute("data-feed-component-open")}`);
    const subjects = [...document.querySelectorAll(SUBJECTS)].map((subject) => {
      const box = subject.getBoundingClientRect();
      return {
        kind: kindOf(subject),
        state: subject.getAttribute("data-diagram-state"),
        width: Math.round(box.width),
        height: Math.round(box.height),
        topOnScreen: box.top >= feed.top - 0.5 && box.top < feed.bottom && box.left >= 0 && box.right <= innerWidth + 0.5,
        whole: within(box, feed),
        /* An answer's heading stays at the top of the feed over the answer. */
        tallerThanFeed: box.height > feed.height - (subject.closest("[data-feed-kind]")?.querySelector(".tl-head")?.getBoundingClientRect().height ?? 0) - 8,
      };
    });
    /* Chart labels are measured from the text itself: an element box alone misses a fractional cut. */
    const cutLabels: string[] = [];
    for (const svg of document.querySelectorAll<SVGSVGElement>("[data-feed-component=chart] svg")) {
      const outer = svg.getBoundingClientRect();
      for (const text of svg.querySelectorAll("text")) {
        const range = document.createRange();
        range.selectNodeContents(text);
        if (!within(range.getBoundingClientRect(), outer)) cutLabels.push(text.textContent ?? "");
      }
    }
    /* A chart's title and its table switch must not touch, wherever the switch sits. */
    let titleOverlap = false;
    for (const figure of document.querySelectorAll("[data-feed-component=chart]")) {
      const title = figure.querySelector("[data-chart-title]");
      const toggle = figure.querySelector("[data-chart-table-toggle]");
      if (!title || !toggle) continue;
      const button = toggle.getBoundingClientRect();
      for (const box of textRects(title)) if (meets(box, button)) titleOverlap = true;
    }
    /* Every control of a component is a whole target: 44 px for a finger, 24 px for a mouse. */
    const floor = phone ? 44 : 24;
    const smallTargets: string[] = [];
    for (const control of document.querySelectorAll<HTMLElement>("[data-feed-component] button, [data-md-table-sortable] button")) {
      const box = control.getBoundingClientRect();
      if (box.height < floor - 0.5 || (phone && box.width < floor - 0.5)) smallTargets.push(`${control.innerText.trim() || control.getAttribute("title") || "?"} ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    /* The ink of a block of text, word by word: a space that hangs past the end of a wrapped line is no text. */
    const wordRects = (root: Node) => {
      const rects: DOMRect[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0));
        }
      }
      return rects;
    };
    /* No control of a source block sits on the block's own text. */
    const controlsOnText: string[] = [];
    for (const block of document.querySelectorAll("[data-feed-component-failed], [data-feed-component=diagram]")) {
      for (const pre of block.querySelectorAll("pre")) {
        const lines = wordRects(pre);
        for (const control of pre.parentElement?.querySelectorAll("button") ?? []) {
          const box = control.getBoundingClientRect();
          if (lines.some((line) => meets(line, box))) controlsOnText.push(control.getAttribute("aria-label") ?? control.getAttribute("title") ?? "button");
        }
      }
    }
    /* Every word of a figure as it is painted: its colour with the opacity it stands under, on the ground behind it. */
    const pigment = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (color: string): number[] => {
      pigment.clearRect(0, 0, 1, 1);
      pigment.fillStyle = "#000";
      pigment.fillStyle = color;
      pigment.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = pigment.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const over = (top: number[], under: number[], alpha = top[3]!) => [0, 1, 2].map((i) => top[i]! * alpha + under[i]! * (1 - alpha));
    const light = (color: number[]) => { const [r, g, b] = color.map((part) => { const c = part / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const ratio = (a: number[], b: number[]) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
    const ground = (element: Element | null): number[] => {
      if (!element) return [255, 255, 255, 1];
      const own = rgba(getComputedStyle(element).backgroundColor);
      return own[3]! >= 0.999 ? own : over(own, ground(element.parentElement));
    };
    const faint: string[] = [];
    const small: string[] = [];
    const cutWords: string[] = [];
    for (const figure of document.querySelectorAll(SUBJECTS)) {
      const walker = document.createTreeWalker(figure, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const words = (node.textContent ?? "").trim();
        const element = node.parentElement!;
        if (!words || !textRects(node).length || element.closest(".sr-only")) continue;
        const style = getComputedStyle(element);
        let alpha = 1;
        for (let at: Element | null = element; at; at = at.parentElement) alpha *= Number(getComputedStyle(at).opacity);
        const under = ground(element);
        const ink = rgba(element instanceof SVGElement ? style.fill : style.color);
        const seen = ratio(over(ink, under, ink[3]! * alpha), under);
        if (seen < 4.5) faint.push(`"${words.slice(0, 30)}" ${seen.toFixed(2)}`);
        if (parseFloat(style.fontSize) < 11) small.push(`"${words.slice(0, 30)}" ${style.fontSize}`);
        /* Words cut by a box that does not scroll. */
        for (let at: Element | null = element; at && at !== figure.parentElement; at = at.parentElement) {
          const box = getComputedStyle(at);
          if (at instanceof HTMLElement && box.overflowX === "hidden" && at.scrollWidth > at.clientWidth + 1 && at.closest("pre") === null) cutWords.push(words.slice(0, 40));
        }
      }
    }
    /* The ground between a figure and the words over and under it, and what stands beside it on the line. */
    const words = [...document.querySelectorAll("[data-tts-body]")].flatMap((body) => {
      const lines: DOMRect[] = [];
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) if (!node.parentElement!.closest(".tl-fig, table") && (node.textContent ?? "").trim()) lines.push(...textRects(node));
      return lines;
    });
    /* A sentence with buttons beside it takes two lines at most; a longer one has the row to itself. */
    const squeezedHeads = () => [...document.querySelectorAll<HTMLElement>(".tl-fig-head[data-says]")].flatMap((head) => {
      const note = head.querySelector(".tl-fig-note");
      const lines = note ? textRects(note) : [];
      const rows = new Set(lines.map((line) => Math.round(line.top))).size;
      const beside = [...head.querySelectorAll("button")].some((button) => { const box = button.getBoundingClientRect(); return lines.some((line) => line.bottom > box.top + 1 && line.top < box.bottom - 1); });
      return rows > 2 && beside ? [`${rows} lines: ${note!.textContent}`] : [];
    });
    /* A row far from the screen is not laid out: its box has a stand-in height, and what is in it has no place yet. */
    const laidOut = [...document.querySelectorAll<HTMLElement>(".tl-fig")].filter((figure) => figure.checkVisibility({ contentVisibilityAuto: true }));
    const placed = laidOut.map((figure, index, all) => {
      const box = figure.getBoundingClientRect();
      const over = Math.max(...words.filter((line) => line.bottom <= box.top + 1).map((line) => line.bottom));
      const under = Math.min(...words.filter((line) => line.top >= box.bottom - 1).map((line) => line.top));
      return {
        over: Number.isFinite(over) && box.top - over < 60 ? Math.round((box.top - over) * 10) / 10 : null,
        under: Number.isFinite(under) && under - box.bottom < 60 ? Math.round((under - box.bottom) * 10) / 10 : null,
        /* From the figure right before it, with no words between. */
        next: index > 0 && box.top - over > box.top - all[index - 1]!.getBoundingClientRect().bottom ? Math.round((box.top - all[index - 1]!.getBoundingClientRect().bottom) * 10) / 10 : null,
        dot: figure.closest(".tl-point")?.querySelector(":scope > .tl-node > .tl-dot") !== null,
      };
    });
    /* A figure is as wide as every other, and so is an answer's text. */
    const widths = (nodes: Iterable<Element>) => [...new Set([...nodes].map((node) => Math.round(node.getBoundingClientRect().width)))];
    return {
      faint, small, cutWords, placed,
      figureWidths: widths(laidOut.filter((figure) => !figure.closest("li, blockquote"))),
      textWidths: widths([...document.querySelectorAll("[data-tts-body]")].filter((text) => text.checkVisibility({ contentVisibilityAuto: true }))),
      squeezed: squeezedHeads(),
      caption: document.querySelector("[data-proto-caption]")?.textContent?.trim() ?? "",
      pageScrollsSideways: document.documentElement.scrollWidth > innerWidth,
      subjects,
      charts: [...document.querySelectorAll<HTMLElement>("[data-feed-component=chart]")].map((figure) => ({
        type: figure.dataset.chartType,
        height: Math.round(figure.getBoundingClientRect().height),
        axisTitles: [...figure.querySelectorAll("[data-chart-axis-title]")].map((title) => title.textContent ?? ""),
        counts: [...figure.querySelectorAll("[data-chart-count]")].map((count) => count.textContent ?? ""),
        /* Every scatter mark as drawn: its series, how many points it stands for, its centre and radius, and how far its count stands from it. */
        marks: [...figure.querySelectorAll<SVGElement>("[data-chart-mark]")].map((mark) => {
          const circle = (mark.tagName === "circle" ? mark : mark.querySelector("circle")!).getBoundingClientRect();
          const count = mark.querySelector("[data-chart-count]");
          const range = document.createRange();
          if (count) range.selectNodeContents(count);
          const text = count ? range.getBoundingClientRect() : null;
          return {
            series: mark.getAttribute("data-chart-mark-series") ?? "",
            count: Number(mark.getAttribute("data-chart-mark")),
            x: circle.left + circle.width / 2, y: circle.top + circle.height / 2, r: Number(mark.querySelector("circle")!.getAttribute("r")),
            label: text ? { left: text.left, right: text.right, top: text.top, bottom: text.bottom } : null,
          };
        }),
        xLabels: [...figure.querySelectorAll("[data-chart-axes] > text:not([data-chart-axis-title])")].map((label) => label.textContent ?? ""),
      })),
      diagrams: [...document.querySelectorAll<HTMLElement>("[data-feed-component=diagram][data-diagram-state=drawn]")].map((figure) => {
        const scroller = figure.querySelector<HTMLElement>("[data-diagram-scroll]");
        const image = figure.querySelector("img");
        const hint = figure.querySelector("[data-diagram-hint]")?.textContent?.trim() ?? "";
        return {
          type: figure.dataset.diagramType,
          image: image?.getAttribute("alt") ?? "",
          natural: image ? [image.naturalWidth, image.naturalHeight] : null,
          scale: scroller ? Number(scroller.dataset.diagramScale) : null,
          labelPx: scroller ? Math.round(Number(scroller.dataset.diagramScale) * 13 * 10) / 10 : null,
          fits: scroller ? scroller.hasAttribute("data-diagram-fits") : null,
          scrollsSideways: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
          edgeFades: scroller ? /transparent/.test(scroller.style.maskImage) : false,
          hint,
          expand: figure.querySelector("[data-diagram-expand]") !== null,
          /* The stable-height budget: what the row reserved while it was queued, and what the drawing took. */
          cutAtStart: scroller ? Math.round(scroller.scrollLeft) : 0,
          estimate: Number(figure.dataset.diagramEstimate),
          drawnHeight: image?.height ?? 0,
        };
      }),
      tables: [...document.querySelectorAll<HTMLElement>("[data-md-table-sortable]")].map((box) => {
        const outer = box.getBoundingClientRect();
        const first = box.querySelector("tbody td");
        const firstBox = first?.getBoundingClientRect();
        /* What the operator can see of the columns, read from the cells themselves. */
        const columns = [...box.querySelectorAll<HTMLElement>("thead th")].map((th) => th.getBoundingClientRect());
        const notWhole = columns.filter((column) => column.right > outer.right + 0.5).length;
        /* A value cut through its glyphs: a text range that crosses the box's right edge. */
        let cutValues = 0;
        for (const cell of box.querySelectorAll("tbody td")) {
          const range = document.createRange();
          range.selectNodeContents(cell);
          if ([...range.getClientRects()].some((rect) => rect.width > 0 && rect.left < outer.right - 0.5 && rect.right > outer.right + 0.5)) cutValues++;
        }
        const hintBox = box.parentElement?.querySelector<HTMLElement>("[data-md-table-hint]") ?? null;
        const hintRect = hintBox?.getBoundingClientRect();
        /* Item 4 of the operator's 2026-12-01 decision: at 768 px a table scrolled inside the reading measure while
           about 120 px of its row stayed empty. The ground left between the table's box and its row's right edge. */
        const row = box.closest(".tl-prose")?.parentElement;
        const rowRight = row ? row.getBoundingClientRect().right - (parseFloat(getComputedStyle(row).paddingRight) || 0) : outer.right;
        return {
          emptyBeside: Math.max(0, Math.round(rowRight - outer.right)),
          scrollsSideways: box.scrollWidth > box.clientWidth + 1,
          hint: hintBox?.textContent?.trim() ?? "",
          /* A table below the feed's fold is not part of the frame; one that shows at all must show its words. */
          inFrame: outer.top < feed.bottom - 0.5 && outer.bottom > feed.top + 0.5,
          hintCount: hintBox ? Number(hintBox.dataset.mdTableHint) : null,
          hintVisible: hintRect ? hintRect.width > 0 && hintRect.left >= 0 && hintRect.right <= innerWidth + 0.5 && hintRect.top >= feed.top - 0.5 && hintRect.bottom <= feed.bottom + 0.5 : false,
          hintPx: hintBox ? parseFloat(getComputedStyle(hintBox).fontSize) : 0,
          columnsNotWhole: notWhole,
          columnCount: columns.length,
          cutValues,
          /* A column's words cut through at rest: a slice that says nothing. The ground of a column that starts at the edge is no slice. */
          slices: [...box.querySelectorAll<HTMLTableCellElement>("thead th")].filter((th) => { const at = th.getBoundingClientRect(); const edge = first?.getBoundingClientRect().right ?? outer.left; return th.cellIndex > 0 && at.left < edge - 1.5 && at.right > edge + 1.5; }).length,
          headers: box.querySelectorAll("[data-md-table-sort]").length,
          moreCue: /transparent/.test(box.style.maskImage),
          firstColumnPinned: first ? getComputedStyle(first).position === "sticky" : false,
          firstColumnWhole: firstBox ? firstBox.left >= outer.left - 0.5 && firstBox.right <= outer.right + 0.5 : false,
        };
      }),
      sources: [...document.querySelectorAll<HTMLElement>("[data-feed-component-failed]")].map((block) => ({ cause: block.dataset.componentFailure, words: block.querySelector("[data-component-why]")?.textContent?.trim() ?? "" })),
      openWords: document.querySelector("[data-feed-component-writing]")?.textContent?.trim() ?? "",
      cutLabels,
      titleOverlap,
      smallTargets,
      controlsOnText,
      hostForeign: [...document.body.children].filter((element) => element.id !== "root" && !element.hasAttribute("data-diagram-frame") && element.tagName !== "SCRIPT").map((element) => element.tagName),
    };
  }, [SUBJECTS, phone] as [string, boolean]);
}

export interface FrameRecord { file: string; variant: number; name: string; width: number; theme: string; lang: string; engine: string; note?: string }

/**
 * Scrolls a subject into the frame. From its top: the whole answer when the
 * subject still fits under it, else the subject's own top edge with the gap
 * above it, so no line of prose is sliced by the pane's header. From its end:
 * the subject's bottom edge, for a subject taller than the feed.
 */
async function bringSubject(page: Page, index = 0, edge: "top" | "end" = "top"): Promise<void> {
  await page.evaluate(([SUBJECTS, index, edge]) => {
    const subject = document.querySelectorAll(SUBJECTS)[index];
    const feed = document.querySelector<HTMLElement>("[data-tail-lines-start]");
    if (!subject || !feed) return;
    const box = subject.getBoundingClientRect();
    const bounds = feed.getBoundingClientRect();
    /* An answer's heading stays at the top of the feed over the answer. */
    const head = subject.closest("[data-feed-kind]")?.querySelector(".tl-head")?.getBoundingClientRect().height ?? 0;
    const view = { top: bounds.top + head, bottom: bounds.bottom, height: bounds.height - head };
    if (box.top >= view.top && box.bottom <= view.bottom) return;
    const row = subject.closest("[data-feed-kind]")?.getBoundingClientRect();
    const first = document.querySelectorAll(SUBJECTS)[0] === subject;
    const by = edge === "end" ? box.bottom - view.bottom + 6
      : first && row && box.bottom - row.top <= bounds.height - 4 ? row.top - bounds.top - 2 : box.top - view.top - 4;
    /* The feed follows its tail until the reader scrolls; a wheel turn the way the view goes is that reader. */
    feed.dispatchEvent(new WheelEvent("wheel", { deltaY: Math.sign(by) * 120, bubbles: true }));
    feed.scrollTop += by;
  }, [SUBJECTS, index, edge] as [string, number, "top" | "end"]);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/**
 * Holds the diagram queue the way a reader's own scrolling does: the host
 * starts a render only once the view has been at rest for 200 ms.
 */
async function holdDiagrams(page: Page, on: boolean): Promise<number> {
  return page.evaluate((on) => {
    const scope = window as unknown as { llvHold?: ReturnType<typeof setInterval>; llvVisual: { lastActivity: () => number } };
    if (scope.llvHold) clearInterval(scope.llvHold);
    const stir = () => window.dispatchEvent(new WheelEvent("wheel", { deltaY: 0 }));
    scope.llvHold = on ? setInterval(stir, 40) : undefined;
    if (on) stir();
    /* When the view last moved, on the trace's clock, read in the same task that stopped moving it. */
    return scope.llvVisual.lastActivity();
  }, on);
}

/** Each figure as it stands: its size and its markup, without the ids and addresses a page makes up. */
const figures = (page: Page) => page.evaluate((SUBJECTS) => [...document.querySelectorAll(SUBJECTS)].map((subject) => {
  const box = subject.getBoundingClientRect();
  return `${Math.round(box.width)}x${Math.round(box.height)} ${subject.outerHTML.replace(/blob:[^"]+/g, "blob").replace(/[«_:]r[\w]*[»_:]/g, "id")}`;
}), SUBJECTS);

/** Where two readings of the figures part. */
function difference(a: string[], b: string[]): string {
  if (a.length !== b.length) return `${a.length} against ${b.length}`;
  const at = a.findIndex((entry, i) => entry !== b[i]);
  const from = [...a[at]!].findIndex((letter, i) => letter !== b[at]![i]);
  return `figure ${at + 1}: "${a[at]!.slice(Math.max(0, from - 40), from + 60)}" against "${b[at]!.slice(Math.max(0, from - 40), from + 60)}"`;
}

export async function captureFrames(browser: Browser, server: VisualEvidenceServer, out: string, wanted: (name: string) => boolean): Promise<{ frames: FrameRecord[]; failures: string[]; readings: Record<string, unknown>[] }> {
  const frames: FrameRecord[] = [];
  const failures: string[] = [];
  const readings: Record<string, unknown>[] = [];
  const views = [...examples("en").map((example) => ({ view: String(example.number), number: example.number })), { view: "twelve", number: 14 }];
  type Look = { width: number; theme: (typeof THEMES)[number]; lang: Lang };
  const looks: Look[] = WIDTHS.flatMap((width) => THEMES.flatMap((theme) => LANGS.map((lang) => ({ width, theme, lang }))));
  const between: Look[] = BETWEEN.flatMap((width) => [{ width, theme: "light", lang: "uk" }, { width, theme: "dark", lang: "en" }]);
  /* Examples 1 to 8 as blocks in the text and as calls of the tool; the other states as blocks. */
  const jobs = views.flatMap(({ view, number }) => [
    ...[...looks, ...between].map((look) => ({ view, number, by: "text" as "text" | "tool", ...look })),
    ...(number <= 8 ? looks.map((look) => ({ view, number, by: "tool" as const, ...look })) : []),
  ]);
  await pool(jobs, async ({ view, number, by, width, theme, lang }) => {
    /* Odd variants are a Claude transcript, even ones a Codex transcript; examples 1 to 8 are what that engine
       wrote. The tool's frames take the other engine, so both draw every example. */
    const engine: Engine = (number % 2 === 1) === (by === "text") ? "claude" : "codex";
    const list = examples(lang, engine);
    const example = list.find((entry) => entry.number === number);
    const name = example?.name ?? (lang === "uk" ? "Знову відкрита розмова з дванадцятьма діаграмами" : "Reopened conversation with twelve diagrams");
    const stem = `${PREFIX}${String(number).padStart(2, "0")}${by === "tool" ? "-tool" : ""}-${width}-${theme}-${lang}`;
    const file = `${stem}.png`;
    if (!wanted(file)) return;
    const phone = PHONES.includes(width);
    /* Every example opens in the running turn first; its transcript then takes the turn's place. */
    const startsLive = number <= 8 && !(BETWEEN as readonly number[]).includes(width);
    const { context, page, pageErrors } = await open(browser, server, `view=${view}&engine=${engine}&by=${by}${startsLive ? "&phase=live" : ""}`, width, theme, lang);
    const fail = (reason: string, at = file) => failures.push(`${at}: ${reason}`);
    const keep = (frame: string, note?: string) => frames.push({ file: frame, variant: number, name, width, theme, lang, engine, ...(note ? { note } : {}) });
    type Read = Awaited<ReturnType<typeof reading>>;
    /* What every frame of every variant is held to. */
    const common = (read: Read, at: string) => {
      if (!read.caption.startsWith(`${number} ·`)) fail(`the caption does not number the variant (${read.caption})`, at);
      if (read.pageScrollsSideways) fail("the page scrolls sideways", at);
      if (read.cutLabels.length) fail(`chart labels cut by the plot: ${read.cutLabels.join(", ")}`, at);
      if (read.titleOverlap) fail("a chart's title runs under its table switch", at);
      if (read.hostForeign.length) fail(`foreign elements under body: ${read.hostForeign.join(", ")}`, at);
      if (read.smallTargets.length) fail(`controls under the target floor: ${read.smallTargets.join(", ")}`, at);
      if (read.faint.length) fail(`words under 4.5:1 against their ground: ${read.faint.slice(0, 6).join(", ")}`, at);
      if (read.small.length) fail(`words under 11 px: ${read.small.slice(0, 6).join(", ")}`, at);
      if (read.squeezed.length) fail(`a sentence is squeezed beside its buttons: ${read.squeezed.join(", ")}`, at);
      if (read.cutWords.length) fail(`words cut by their box: ${read.cutWords.slice(0, 6).join(", ")}`, at);
      if (read.controlsOnText.length) fail(`a control sits on a source block's text: ${read.controlsOnText.join(", ")}`, at);
      for (const chart of read.charts) if (chart.height !== CHART_HEIGHT) fail(`a ${chart.type} chart is ${chart.height} px tall; its row reserved ${CHART_HEIGHT} px`, at);
      for (const diagram of read.diagrams) {
        /* Never under the label floor; a drawing that does not fit says so, fades at its edge and offers the whole view. */
        if ((diagram.scale ?? 1) < LABEL_FLOOR - 0.001) fail(`a diagram is shown at ${diagram.labelPx} px labels`, at);
        if (!diagram.expand) fail("a diagram has no expand control", at);
        if (diagram.scrollsSideways && (!diagram.edgeFades || !diagram.hint)) fail(`a diagram scrolls sideways with no cue (fade ${diagram.edgeFades}, words "${diagram.hint}")`, at);
        if (!diagram.scrollsSideways && diagram.fits === false) fail("a diagram is marked as not fitting and does not scroll", at);
      }
      for (const table of read.tables) {
        const words = table.hint;
        if (table.scrollsSideways && ((table.inFrame && !table.hintVisible) || !words || table.hintPx < 11 || table.hintCount !== table.columnsNotWhole || (table.columnsNotWhole > 0 && !words.includes(String(table.columnsNotWhole))))) fail(`a table hides columns and the words above it do not name them (${JSON.stringify(table)})`, at);
        if (!table.scrollsSideways && table.hint) fail(`a table that fits says it scrolls (${JSON.stringify(table)})`, at);
        if (table.slices) fail(`a table shows a slice of ${table.slices} columns beside its first (${JSON.stringify(table)})`, at);
        if (table.scrollsSideways && table.emptyBeside > 16) fail(`a table scrolls while ${table.emptyBeside} px of its row stay empty beside it`, at);
        if (table.scrollsSideways && (!table.moreCue || !table.firstColumnPinned || !table.firstColumnWhole)) fail(`a table hides columns with no cue or loses its first column (${JSON.stringify(table)})`, at);
      }
    };
    try {
      await settled(page);
      if (view === "twelve") {
        /* The reopened conversation, one screen back from where it opens, with the queue held as a reader's
           scrolling holds it: the diagrams that came near wait at their reserved height. The same place is
           framed again once they are drawn. */
        await holdDiagrams(page, true);
        const startsAtHold = (await trace(page)).filter((entry) => entry.event === "start").length;
        /* Back through the conversation, half a screen at a time, until a queued row is on screen. */
        const onScreen = () => page.evaluate((SUBJECTS) => {
          const feed = document.querySelector<HTMLElement>("[data-tail-lines-start]")!.getBoundingClientRect();
          return [...document.querySelectorAll(SUBJECTS)].findIndex((subject) => subject.getAttribute("data-diagram-state") === "queued" && subject.getBoundingClientRect().bottom > feed.top + 40 && subject.getBoundingClientRect().top < feed.bottom - 40);
        }, SUBJECTS);
        let queuedIndex = await onScreen();
        for (let step = 0; step < 12 && queuedIndex < 0; step++) {
          await page.evaluate((FEED) => {
            const feed = document.querySelector<HTMLElement>(FEED)!;
            feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
            feed.scrollTop = Math.max(0, feed.scrollTop - feed.clientHeight / 2);
          }, FEED);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          queuedIndex = await onScreen();
        }
        if (queuedIndex < 0) fail("no queued diagram is on screen one screen back from the tail");
        else await bringSubject(page, queuedIndex);
        const waiting = await reading(page, phone);
        const queued = await page.evaluate((SUBJECTS) => {
          const feed = document.querySelector<HTMLElement>("[data-tail-lines-start]")!.getBoundingClientRect();
          return [...document.querySelectorAll<HTMLElement>(SUBJECTS)].map((subject, index) => ({ index, box: subject.getBoundingClientRect(), state: subject.dataset.diagramState, estimate: Number(subject.dataset.diagramEstimate), words: subject.querySelector("span")?.textContent?.trim() ?? "" }))
            .filter((entry) => entry.state === "queued" && entry.box.top < feed.bottom && entry.box.bottom > feed.top)
            .map((entry) => ({ index: entry.index, height: Math.round(entry.box.height), top: Math.round(entry.box.top), estimate: entry.estimate, words: entry.words }));
        }, SUBJECTS);
        await page.screenshot({ path: path.join(out, file) });
        keep(file, `${queued.length} queued at their reserved height`);
        common(waiting, file);
        if (!queued.length) fail("no queued diagram is in the frame");
        if (queued.some((entry) => entry.words !== translate(lang, "visual.diagram.waiting"))) fail(`a queued diagram does not say it is waiting (${queued.map((entry) => entry.words).join(", ")})`);
        /* The quiet-interval rule: nothing started while the view was busy, and the first render after it
           came to rest started no sooner than 200 ms later. */
        const startsWhileHeld = (await trace(page)).filter((entry) => entry.event === "start").length;
        /* A drawn diagram moves the feed, which is itself a scroll; the rest is measured from the last move before the first render. */
        const cameToRestAt = await holdDiagrams(page, false);
        await settled(page);
        const firstStartAt = (await trace(page)).filter((entry) => entry.event === "start")[startsWhileHeld]?.at ?? null;
        const quietMs = firstStartAt === null ? null : firstStartAt - cameToRestAt;
        const drawnFile = `${stem}-drawn.png`;
        const drawn = await page.evaluate(([SUBJECTS, indexes]) => {
          const all = [...document.querySelectorAll<HTMLElement>(SUBJECTS)];
          return indexes.map((index) => ({ index, state: all[index]!.dataset.diagramState, height: Math.round(all[index]!.getBoundingClientRect().height), top: Math.round(all[index]!.getBoundingClientRect().top), type: all[index]!.dataset.diagramType }));
        }, [SUBJECTS, queued.map((entry) => entry.index)] as [string, number[]]);
        await page.screenshot({ path: path.join(out, drawnFile) });
        keep(drawnFile, "the same place once the queue ran");
        const after = await reading(page, phone);
        common(after, drawnFile);
        const shift = queued.map((entry, i) => ({ type: drawn[i]!.type, queuedHeight: entry.height, drawnHeight: drawn[i]!.height, grewBy: drawn[i]!.height - entry.height, topMovedBy: drawn[i]!.top - entry.top }));
        if (drawn.some((entry) => entry.state !== "drawn")) fail("a queued diagram was not drawn once the queue ran", drawnFile);
        if (startsWhileHeld !== startsAtHold) fail(`${startsWhileHeld - startsAtHold} renders started while the view was moving`);
        if (quietMs === null || quietMs < 200) fail(`a render started ${quietMs} ms after the view last moved`, drawnFile);
        readings.push({ file, queued, heightWhileQueued: shift, quietInterval: { startedWhileMoving: startsWhileHeld - startsAtHold, firstStartAfterRestMs: quietMs }, ...waiting });
        readings.push({ file: drawnFile, ...after });
        if (pageErrors.length) fail(`page errors: ${pageErrors.join(" | ")}`);
        return;
      }
      if (startsLive) {
        const drawAllSubjects = async () => {
          for (let index = 0; index < await page.locator(SUBJECTS).count(); index++) { await bringSubject(page, index); await settled(page); }
          await bringSubject(page, 0);
          await settled(page);
        };
        await drawAllSubjects();
        const live = await figures(page);
        const liveFile = `${stem}-live.png`;
        await page.screenshot({ path: path.join(out, liveFile) });
        keep(liveFile, "while the turn runs");
        common(await reading(page, phone), liveFile);
        await page.evaluate(() => (window as unknown as { llvVisual: { settle: () => void } }).llvVisual.settle());
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await drawAllSubjects();
        const reloaded = await figures(page);
        if (!live.length || JSON.stringify(live) !== JSON.stringify(reloaded)) fail(`the reloaded figures are not the live ones (${difference(live, reloaded)})`);
      }
      /* One frame per subject that no earlier frame of this variant shows whole. */
      const count = await page.locator(SUBJECTS).count();
      if (!count) fail("no component, open block, source block or sortable table is drawn");
      for (let index = 0, part = 1; index < count; part++) {
        await bringSubject(page, index);
        await settled(page);
        /* A diagram drawn after the first scroll moved what is below it. */
        await bringSubject(page, index);
        await settled(page);
        const read = await reading(page, phone);
        const frame: string = part === 1 ? file : `${stem}-part-${part}.png`;
        const subject = read.subjects[index]!;
        await page.screenshot({ path: path.join(out, frame) });
        const whole = read.subjects.filter((entry) => entry.whole).map((entry) => entry.kind);
        keep(frame, part === 1 && whole.length === read.subjects.length ? undefined : `whole in this frame: ${whole.join(", ") || "none"}; top of: ${subject.kind}`);
        readings.push({ file: frame, ...read });
        common(read, frame);
        if (!subject.topOnScreen) fail(`the top of the ${subject.kind} is not on screen`, frame);
        if (!subject.whole && !subject.tallerThanFeed) fail(`the ${subject.kind} fits the feed and is not whole in its frame`, frame);
        if (subject.tallerThanFeed) {
          /* Taller than the feed: its other end gets a frame of its own. */
          await bringSubject(page, index, "end");
          const end = `${frame.replace(/\.png$/, "")}-end.png`;
          await page.screenshot({ path: path.join(out, end) });
          keep(end, `the end of the ${subject.kind}, which is taller than the feed`);
          const endRead = await reading(page, phone);
          readings.push({ file: end, ...endRead });
          common(endRead, end);
        }
        let next = index + 1;
        while (next < count && read.subjects[next]!.whole) next++;
        index = next;
        if (part === 1) {
          if (read.subjects.some((entry) => entry.kind === "diagram" && entry.state !== "drawn")) fail("a diagram is not drawn");
          /* The states that are raw by design say why, in words of their own. */
          if (number === 10 && read.sources[0]?.cause !== "invalid") fail(`an invalid block does not say so (${JSON.stringify(read.sources)})`);
          if (number === 11 && read.sources[0]?.cause !== "cut-off") fail(`an interrupted block does not say so (${JSON.stringify(read.sources)})`);
          if ((number === 10 || number === 11) && read.sources[0]?.words !== `${translate(lang, "visual.notDrawn.chart")}: ${translate(lang, number === 10 ? "visual.cause.invalid" : "visual.cause.cut-off")}`) fail(`the source block's words are not in ${lang} (${read.sources[0]?.words})`);
          if (number === 9 && (read.subjects[0]?.kind !== "open:chart" || read.subjects[0].height !== CHART_HEIGHT || read.openWords !== translate(lang, "visual.writing.chart"))) fail(`the open fence is not a named box at its reserved height (${JSON.stringify(read.subjects[0])}, "${read.openWords}")`);
          if (number === 4) {
            const chart = read.charts[0];
            /* The unit the real answer gave its value axis, whole, in its title: after the label, or inside a label that already names it. */
            const unit = (JSON.parse(list.find((entry) => entry.number === 4)!.answer.match(/```chart\n([\s\S]*?)\n```/)![1]!) as { unit?: string }).unit ?? "";
            if (!chart?.axisTitles.some((title) => !title.endsWith("…") && title.toLowerCase().includes(unit.toLowerCase()))) fail(`the scatter chart's value axis does not carry its unit ${unit} (${chart?.axisTitles.join(" | ")})`);
            /* The 2026-12-01 amendment: points drawn on one place are one mark with «×N» beside it, never a pile of discs, and every mark stands where its value is. */
            const points = (JSON.parse(list.find((entry) => entry.number === 4)!.answer.match(/```chart\n([\s\S]*?)\n```/)![1]!) as { series: { data: unknown[] }[] }).series.reduce((sum, series) => sum + series.data.length, 0);
            const marks = chart?.marks ?? [];
            if (marks.reduce((sum, mark) => sum + mark.count, 0) !== points) fail(`the scatter marks stand for ${marks.reduce((sum, mark) => sum + mark.count, 0)} of ${points} points`);
            if (!marks.some((mark) => mark.count > 1)) fail("the scatter chart merges no coincident points");
            const apart = (label: { left: number; right: number; top: number; bottom: number }, mark: { x: number; y: number; r: number }) => Math.hypot(Math.max(label.left - mark.x, 0, mark.x - label.right), Math.max(label.top - mark.y, 0, mark.y - label.bottom)) - mark.r;
            for (const mark of marks) {
              if (mark.count > 1 && !mark.label) { fail(`a merged mark carries no count (${JSON.stringify(mark)})`); continue; }
              if (!mark.label) continue;
              const own = apart(mark.label, mark);
              if (own > 9) fail(`a count stands ${own.toFixed(1)} px from its mark`);
              for (const other of marks) if (other !== mark && apart(mark.label, other) < Math.max(1, own - 0.5)) fail(`a count stands nearer to another mark than to its own (${JSON.stringify([mark, other])})`);
            }
            for (const [i, a] of marks.entries()) for (const b of marks.slice(i + 1)) {
              if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - 0.1) fail(`two marks overlap: ${JSON.stringify([a, b])}`);
            }
          }
          if (number === 2 && !read.charts[0]?.xLabels.includes("23")) fail(`the zero day is not named on the axis (${read.charts[0]?.xLabels.join(" ")})`);
        }
      }
      if (pageErrors.length) fail(`page errors: ${pageErrors.join(" | ")}`);
    } catch (error) {
      await page.screenshot({ path: path.join(out, `${PREFIX}failure-${file}`) }).catch(() => undefined);
      failures.push(`${file}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    } finally { await context.close(); }
  });
  /* A figure stands the same way in both paths: no dot of its own, and one distance to the words over it and one to the words under it. */
  for (const width of WIDTHS) for (const side of ["over", "under", "next"] as const) {
    const seen = new Set(readings.filter((entry) => String(entry.file).includes(`-${width}-`)).flatMap((entry) => ((entry.placed ?? []) as Record<typeof side, number | null>[]).map((at) => at[side])).filter((gap) => gap !== null));
    if (seen.size && Math.max(...seen) - Math.min(...seen) > 1.5) failures.push(`${width}: figures stand ${[...seen].sort((a, b) => a - b).join(", ")} px ${{ over: "under the words over them", under: "over the words under them", next: "under the figure before them" }[side]}`);
  }
  for (const width of [...WIDTHS, ...BETWEEN]) for (const what of ["figureWidths", "textWidths"] as const) {
    const seen = new Set(readings.filter((entry) => String(entry.file).includes(`-${width}-`)).flatMap((entry) => (entry[what] ?? []) as number[]));
    if (seen.size > 1) failures.push(`${width}: ${what === "figureWidths" ? "figures" : "answers"} are ${[...seen].sort((a, b) => a - b).join(", ")} px wide`);
  }
  for (const entry of readings) if (((entry.placed ?? []) as { dot: boolean }[]).some((at) => at.dot)) failures.push(`${String(entry.file)}: a figure has a dot of its own on the line`);
  return { frames, failures, readings };
}

/* ---------- interactions: tooltip, legend, table view, sorting, show as text ---------- */

export async function captureInteractions(browser: Browser, server: VisualEvidenceServer, out: string, wanted: (name: string) => boolean = () => true): Promise<{ frames: FrameRecord[]; failures: string[]; sorting: Record<string, unknown>[]; expanded: Record<string, unknown>[] }> {
  const frames: FrameRecord[] = [];
  const failures: string[] = [];
  const sorting: Record<string, unknown>[] = [];
  const expanded: Record<string, unknown>[] = [];
  const shot = async (page: Page, record: Omit<FrameRecord, "file"> & { suffix: string }) => {
    const file = `${PREFIX}${String(record.variant).padStart(2, "0")}-${record.width}-${record.theme}-${record.lang}-${record.suffix}.png`;
    await page.screenshot({ path: path.join(out, file) });
    frames.push({ file, variant: record.variant, name: record.name, width: record.width, theme: record.theme, lang: record.lang, engine: record.engine, note: record.note });
  };
  /* Where a chart's tooltip stands: above the plot, so it covers nothing drawn there, inside its card, clear of the title and of the table switch. */
  const tipPlace = (page: Page) => page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("[data-chart-tooltip-box]")!;
    const tip = box.getBoundingClientRect();
    const figure = document.querySelector("[data-feed-component=chart]")!;
    const card = figure.getBoundingClientRect();
    const drawn = [...figure.querySelectorAll("[data-chart-plot] svg text, [data-chart-plot] svg circle, [data-chart-plot] svg path, [data-chart-plot] svg rect")].map((mark) => mark.getBoundingClientRect()).filter((at) => at.width > 0 || at.height > 0);
    const over = (at: DOMRect) => at.right > tip.left && at.left < tip.right && at.bottom > tip.top + 0.5 && at.top < tip.bottom - 0.5;
    const beside = [...figure.querySelectorAll<HTMLElement>("[data-chart-title], [data-chart-table-toggle]")].filter((at) => getComputedStyle(at).visibility !== "hidden" && over(at.getBoundingClientRect())).map((at) => at.innerText);
    return {
      text: box.innerText.replace(/\s+/g, " "),
      insideCard: tip.left >= card.left - 0.5 && tip.right <= card.right + 0.5 && tip.top >= card.top - 0.5 && tip.bottom <= card.bottom + 0.5,
      cut: box.scrollWidth > box.clientWidth + 1,
      covers: drawn.filter(over).length,
      beside,
    };
  });
  const badTip = (tip: Awaited<ReturnType<typeof tipPlace>>) => !tip.insideCard || tip.cut || tip.covers > 0 || tip.beside.length > 0;
  await pool(([320, 390, 560, 768, 1440] as const).flatMap((width) => LANGS.map((lang) => ({ width, lang }))), async ({ width, lang }) => {
    const theme = width === 390 || width === 768 ? "dark" : "light";
    const tag = `${width}-${theme}-${lang}`;
    const phone = PHONES.includes(width);
    const charts = phone || width === 1440;
    const names = Object.fromEntries(examples(lang).map((example) => [example.number, example.name]));
    /* 1: the line chart's tooltip, a hidden series, the table view. */
    if (charts && wanted(`01-${tag}`)) {
      const { context, page, pageErrors } = await open(browser, server, "view=1&engine=claude", width, theme, lang);
      try {
        await settled(page);
        const plot = page.locator("[data-chart-plot] svg");
        const box = (await plot.boundingBox())!;
        const point = { x: box.x + box.width * 0.62, y: box.y + box.height * 0.4 };
        if (phone) await page.touchscreen.tap(point.x, point.y); else await page.mouse.move(point.x, point.y);
        await page.locator("[data-chart-tooltip]").waitFor();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const tip = await tipPlace(page);
        if (badTip(tip)) failures.push(`${tag}: the chart tooltip covers something or is cut (${JSON.stringify(tip)})`);
        if (!/Claude/.test(tip.text) || !/Codex/.test(tip.text)) failures.push(`${tag}: the tooltip does not list every series (${tip.text})`);
        if (!(lang === "uk" ? /\d+,\d\d\s?\$/ : /\$\d+\.\d\d/).test(tip.text)) failures.push(`${tag}: the tooltip's currency is not in the ${lang} format (${tip.text})`);
        await shot(page, { variant: 1, name: names[1], width, theme, lang, engine: "claude", suffix: "tooltip", note: tip.text });
        if (!phone) await page.mouse.move(2, 2); else await page.touchscreen.tap(195, 120);
        /* Keyboard: the plot takes focus and the arrows step through the days; the tooltip covers nothing at any of them. */
        await page.locator("[data-chart-plot]").focus();
        for (let day = 0; day < 14; day++) {
          await page.keyboard.press("ArrowRight");
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          if (!await page.locator("[data-chart-tooltip]").count()) { failures.push(`${tag}: the arrow keys show no tooltip`); break; }
          const at = await tipPlace(page);
          if (badTip(at)) failures.push(`${tag}: the tooltip at day ${day + 1} covers something or is cut (${JSON.stringify(at)})`);
        }
        await page.keyboard.press("Escape");
        const legend = page.locator("[data-chart-legend] button").nth(1);
        await legend.click();
        const hidden = await page.evaluate(() => ({ pressed: document.querySelectorAll('[data-chart-legend] button[aria-pressed="false"]').length, drawn: document.querySelectorAll("[data-chart-series]").length }));
        if (hidden.pressed !== 1 || hidden.drawn !== 1) failures.push(`${tag}: hiding a series left ${hidden.drawn} drawn`);
        await shot(page, { variant: 1, name: names[1], width, theme, lang, engine: "claude", suffix: "series-hidden" });
        await legend.click();
        const toggle = page.locator("[data-chart-table-toggle]");
        if ((await toggle.textContent())?.trim() !== translate(lang, "visual.chart.showTable")) failures.push(`${tag}: the table switch is not in ${lang}`);
        await toggle.click();
        await page.locator("[data-chart-table]").waitFor();
        await bringSubject(page);
        const table = await page.evaluate(() => {
          const figure = document.querySelector("[data-feed-component=chart]")!;
          const card = figure.getBoundingClientRect();
          const feed = document.querySelector<HTMLElement>("[data-tail-lines-start]")!.getBoundingClientRect();
          const rows = [...figure.querySelectorAll("[data-chart-table] tbody tr")].map((row) => row.getBoundingClientRect());
          const box = figure.querySelector("[data-chart-table]")!.parentElement!;
          return {
            rows: rows.length,
            rowsInsideCard: rows.every((row) => row.top >= card.top && row.bottom <= card.bottom),
            rowsOnScreen: rows.filter((row) => row.top >= feed.top - 0.5 && row.bottom <= feed.bottom + 0.5).length,
            scrollsInside: box.scrollHeight > box.clientHeight + 1,
            legend: figure.querySelector("[data-chart-legend]") !== null,
            tableWidth: Math.round(figure.querySelector("[data-chart-table]")!.getBoundingClientRect().width),
            cardWidth: Math.round(card.width),
          };
        });
        if (table.rows !== 14) failures.push(`${tag}: the table view has ${table.rows} of 14 rows`);
        if (!table.rowsInsideCard || table.scrollsInside) failures.push(`${tag}: the table view cuts its rows (${JSON.stringify(table)})`);
        if (table.legend) failures.push(`${tag}: the table view repeats the series in a legend`);
        if (table.tableWidth < table.cardWidth - 30) failures.push(`${tag}: the table view is ${table.tableWidth} px in a ${table.cardWidth} px card`);
        await shot(page, { variant: 1, name: names[1], width, theme, lang, engine: "claude", suffix: "table-view", note: `${table.rowsOnScreen} of ${table.rows} rows in this frame` });
        if (table.rowsOnScreen < table.rows) {
          await bringSubject(page, 0, "end");
          await shot(page, { variant: 1, name: names[1], width, theme, lang, engine: "claude", suffix: "table-view-end", note: "the last rows of the table view" });
        }
        if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) { failures.push(`${tag} chart: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
    }
    /* 4: the scatter chart's tooltip on a mark that stands for several points, at 390, 768 and 1440 px in both
       themes (the 2026-12-01 amendment about the «доміно» frame). */
    if (width !== 560) for (const theme of THEMES) {
      const tag = `${width}-${theme}-${lang}`;
      if (!wanted(`04-${tag}`)) continue;
      const { context, page, pageErrors } = await open(browser, server, "view=4&engine=codex", width, theme, lang);
      try {
        await settled(page);
        const mark = await page.evaluate(() => {
          /* A mark that stands for several points: the one the «доміно» frame was about. */
          const box = [...document.querySelectorAll("[data-chart-mark]")].find((entry) => Number(entry.getAttribute("data-chart-mark")) > 1)!.querySelector("circle")!.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        });
        if (phone) await page.touchscreen.tap(mark.x, mark.y); else await page.mouse.move(mark.x, mark.y);
        await page.locator("[data-chart-tooltip-box]").waitFor();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const tip = await tipPlace(page);
        if (badTip(tip)) failures.push(`${tag}: the scatter tooltip covers something or is cut (${JSON.stringify(tip)})`);
        if (!/×\d+/.test(tip.text)) failures.push(`${tag}: the scatter tooltip does not count the points its mark stands for (${tip.text})`);
        /* The active mark is outlined itself: no ring or disc is drawn over it or beside it. */
        const extra = await page.evaluate(() => [...document.querySelectorAll("[data-feed-component=chart] svg circle")].filter((circle) => !circle.closest("[data-chart-mark]")).length);
        if (extra) failures.push(`${tag}: ${extra} circles are drawn outside the marks (a marker stacked on the active one)`);
        if (!(await page.locator("[data-chart-active]").count())) failures.push(`${tag}: the active mark is not marked`);
        /* The unit the real answer gave its value axis. */
        const unit = (JSON.parse(examples(lang, "codex")[3]!.answer.match(/```chart\n([\s\S]*?)\n```/)![1]!) as { unit?: string }).unit ?? "";
        if (unit && !tip.text.includes(unit)) failures.push(`${tag}: the scatter tooltip does not carry the unit ${unit} (${tip.text})`);
        await shot(page, { variant: 4, name: names[4], width, theme, lang, engine: "codex", suffix: "tooltip", note: tip.text });
        if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) { failures.push(`${tag} scatter: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
    }
    /* 7: sorting by a text, a number and a date column; every row's cells stay together (acceptance case 11),
       and the lane's name stays in sight in every sort. */
    if (wanted(`07-${tag}`)) {
      const { context, page, pageErrors } = await open(browser, server, "view=7&engine=claude", width, theme, lang);
      try {
        await settled(page);
        const rowsOf = () => page.evaluate(() => [...document.querySelectorAll("[data-md-table-sortable] tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => (cell as HTMLElement).innerText.trim())));
        /* The first column as the reader sees it: pinned at the table's left edge, whole, over whatever scrolled under it. */
        const laneColumn = () => page.evaluate(() => {
          const box = document.querySelector<HTMLElement>("[data-md-table-sortable]")!;
          const outer = box.getBoundingClientRect();
          const cells = [...box.querySelectorAll("tbody tr td:first-child")].map((cell) => cell.getBoundingClientRect());
          return {
            scrolled: Math.round(box.scrollLeft),
            whole: cells.every((cell) => cell.left >= outer.left - 0.5 && cell.right <= outer.right + 0.5 && cell.width > 40),
            atLeftEdge: cells.every((cell) => Math.abs(cell.left - outer.left) <= 1),
            /* On top of the columns that scrolled under it: no point inside a lane cell shows another column. A cell under the answer's head or past the feed's edge shows neither. */
            onTop: [...box.querySelectorAll("tbody tr td:first-child")].every((cell, i) => { const hit = document.elementFromPoint(cells[i]!.left + cells[i]!.width / 2, cells[i]!.top + cells[i]!.height / 2)?.closest("td"); return !hit || hit === cell; }),
            cueRight: /transparent/.test(box.style.maskImage),
            scrollable: box.scrollWidth > box.clientWidth + 1,
            /* A column cut through by the pinned one's edge, once the box has come to rest. */
            slices: [...box.querySelectorAll<HTMLTableCellElement>("thead th")].filter((th) => { const at = th.getBoundingClientRect(); return th.cellIndex > 0 && at.left < cells[0]!.right - 1.5 && at.right > cells[0]!.right + 1.5; }).length,
          };
        });
        const original = await rowsOf();
        const whole = (rows: string[][]) => rows.every((row) => original.some((before) => before.join("|") === row.join("|"))) && rows.length === original.length;
        const press = async (column: number, times = 1) => {
          const header = page.locator(`[data-md-table-sort="${column}"]`);
          await header.scrollIntoViewIfNeeded();
          for (let i = 0; i < times; i++) {
            const before = await header.getAttribute("data-sorted");
            await header.click();
            await page.waitForFunction(([at, was]) => document.querySelector(`[data-md-table-sort="${at}"]`)!.getAttribute("data-sorted") !== was, [String(column), before] as const, { timeout: 10_000 });
          }
        };
        const lanes: Record<string, unknown>[] = [];
        const check = async (label: string) => {
          await page.waitForTimeout(120);
          const lane = await laneColumn();
          if (lane.slices) failures.push(`${tag}: sorted by ${label}, a slice of a column stands beside the lane column (${JSON.stringify(lane)})`);
          lanes.push({ sort: label, ...lane });
          if (!lane.whole || !lane.atLeftEdge || !lane.onTop) failures.push(`${tag}: sorted by ${label}, the lane column is not whole at the table's left edge (${JSON.stringify(lane)})`);
          if (lane.scrollable && lane.scrolled === 0 && !lane.cueRight) failures.push(`${tag}: sorted by ${label}, the table hides columns with no cue`);
        };
        await check("nothing");
        await press(0);
        const byText = await rowsOf();
        await check("text");
        await shot(page, { variant: 7, name: names[7], width, theme, lang, engine: "claude", suffix: "sorted-text" });
        await press(0, 2);
        await press(4, 2);
        const byNumber = await rowsOf();
        await check("number");
        await shot(page, { variant: 7, name: names[7], width, theme, lang, engine: "claude", suffix: "sorted-number-desc" });
        await press(4);
        await press(3);
        const byDate = await rowsOf();
        await check("date");
        await shot(page, { variant: 7, name: names[7], width, theme, lang, engine: "claude", suffix: "sorted-date" });
        /* The keyboard path: the heading is a button, and Enter sorts. */
        await press(3, 2);
        await page.locator('[data-md-table-sort="5"]').focus();
        await page.keyboard.press("Enter");
        const byCost = await rowsOf();
        await check("cost");
        const sortState = await page.evaluate(() => [...document.querySelectorAll("[data-md-table-sortable] th")].map((th) => th.getAttribute("aria-sort")));
        const record = {
          tag,
          text: byText.map((row) => row[0]),
          numberDescending: byNumber.map((row) => row[4]),
          date: byDate.map((row) => row[3]),
          costByKeyboard: byCost.map((row) => row[5]),
          ariaSort: sortState,
          rowsWhole: [byText, byNumber, byDate, byCost].every(whole),
          laneColumn: lanes,
        };
        sorting.push(record);
        if (!record.rowsWhole) failures.push(`${tag}: a sort split a row's cells`);
        if (record.text.join() !== [...record.text].sort((a, b) => a.localeCompare(b)).join()) failures.push(`${tag}: the text column is not in order (${record.text.join(", ")})`);
        if (record.numberDescending.join() !== [...record.numberDescending].sort((a, b) => Number(b) - Number(a)).join()) failures.push(`${tag}: the number column is not in descending order (${record.numberDescending.join(", ")})`);
        if (record.date.join() !== [...record.date].sort().join()) failures.push(`${tag}: the date column is not in order (${record.date.join(", ")})`);
        const costs = record.costByKeyboard.map((cost) => Number(cost.replace("$", "")));
        if (costs.join() !== [...costs].sort((a, b) => a - b).join()) failures.push(`${tag}: Enter on the cost heading did not sort it (${record.costByKeyboard.join(", ")})`);
        if (sortState[5] !== "ascending") failures.push(`${tag}: aria-sort does not name the sorted column`);
        /* A table whose rows have unequal cell counts has no sort control. */
        await show(page, [{ ask: "Uneven table", answer: "| A | B |\n|---|---|\n| 1 | 2 |\n| 3 |\n| 4 | 5 |" }]);
        await page.waitForFunction(() => document.querySelectorAll("table").length === 1 && !document.querySelector("[data-md-table-sort]"));
        if (await page.locator("[data-md-table-sortable]").count()) failures.push(`${tag}: a table with unequal cell counts offers sorting`);
        if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) { failures.push(`${tag} table: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
    }
    /* 5: the diagram's "show as text" switch reveals the source with its copy control. */
    if (charts && wanted(`05-${tag}`)) {
      const { context, page } = await open(browser, server, "view=5&engine=claude", width, theme, lang);
      try {
        await settled(page);
        const toggle = page.locator("[data-diagram-text-toggle]");
        if ((await toggle.textContent())?.trim() !== translate(lang, "visual.diagram.showText")) failures.push(`${tag}: the text switch is not in ${lang}`);
        await toggle.click();
        await page.locator("[data-feed-component=diagram] pre").waitFor();
        const source = await page.locator("[data-feed-component=diagram] pre").innerText();
        /* The source the real answer wrote, line for line. */
        const written = examples(lang, "claude")[4]!.answer.match(/```mermaid\n([\s\S]*?)\n```/)![1]!;
        if (source.trim() !== written.trim()) failures.push(`${tag}: "show as text" does not show the source (${JSON.stringify(source.slice(0, 80))})`);
        await bringSubject(page);
        await shot(page, { variant: 5, name: names[5], width, theme, lang, engine: "claude", suffix: "as-text" });
      } catch (error) { failures.push(`${tag} diagram: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
    }
    /* 6 and 13: a drawing wider than the feed. Its far end, reached by scrolling the box, and the whole of it
       in the full-screen viewer, at fit and zoomed until its labels are at full size. */
    for (const [number, engine] of [[6, "codex"], [13, "claude"]] as const) {
      if (!wanted(`${String(number).padStart(2, "0")}-${tag}`)) continue;
      const { context, page, pageErrors } = await open(browser, server, `view=${number}&engine=${engine}`, width, theme, lang);
      try {
        await settled(page);
        await bringSubject(page);
        await settled(page);
        const figure = page.locator("[data-feed-component=diagram]").first();
        const state = () => figure.evaluate((element) => {
          const scroller = element.querySelector<HTMLElement>("[data-diagram-scroll]")!;
          return { scrollable: scroller.scrollWidth > scroller.clientWidth + 1, left: Math.round(scroller.scrollLeft), most: scroller.scrollWidth - scroller.clientWidth, mask: scroller.style.maskImage, scale: Number(scroller.dataset.diagramScale), hint: element.querySelector("[data-diagram-hint]")?.textContent?.trim() ?? "" };
        });
        const before = await state();
        const record: Record<string, unknown> = { tag, variant: number, labelPxInFeed: Math.round(before.scale * 130) / 10, scrollsSideways: before.scrollable, words: before.hint };
        if (before.scrollable) {
          if (before.hint !== translate(lang, "visual.diagram.scrolls")) failures.push(`${tag}: variant ${number} scrolls sideways and does not say so in ${lang} ("${before.hint}")`);
          if (/calc\(100% - \d+px\), transparent/.test(before.mask) !== before.left < before.most - 1 || /^linear-gradient\(to right, transparent/.test(before.mask) !== before.left > 1) failures.push(`${tag}: variant ${number} at rest does not fade at the edges that hide more (${JSON.stringify(before)})`);
          /* Scrolled to its far end: the cue moves to the left edge. */
          await figure.evaluate((element) => { const scroller = element.querySelector<HTMLElement>("[data-diagram-scroll]")!; scroller.scrollLeft = scroller.scrollWidth; });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const end = await state();
          if (end.left < end.most - 1) failures.push(`${tag}: variant ${number} does not scroll to its far end`);
          if (!/^linear-gradient\(to right, transparent/.test(end.mask) || /calc\(100% - \d+px\), transparent/.test(end.mask)) failures.push(`${tag}: variant ${number} at its far end does not fade at its left edge alone (${end.mask})`);
          await shot(page, { variant: number, name: names[number], width, theme, lang, engine, suffix: "scrolled-end", note: "the drawing's far end, reached by scrolling its box" });
        }
        /* The whole drawing, one press away. */
        await figure.locator("[data-diagram-expand]").click();
        const viewer = page.locator('[role="dialog"][aria-modal="true"]');
        await viewer.locator("img").waitFor();
        await page.waitForFunction(() => { const image = document.querySelector<HTMLImageElement>('[role="dialog"] img'); return Boolean(image?.complete && image.naturalWidth); });
        await page.waitForTimeout(150);
        const measure = () => viewer.locator("img").evaluate((image: HTMLImageElement) => {
          const box = image.getBoundingClientRect();
          return { shown: [Math.round(box.width), Math.round(box.height)], natural: [image.naturalWidth, image.naturalHeight], whole: box.left >= -0.5 && box.top >= -0.5 && box.right <= innerWidth + 0.5 && box.bottom <= innerHeight + 0.5 };
        });
        const labelOf = (read: Awaited<ReturnType<typeof measure>>) => (read.shown[0]! / read.natural[0]!) * 13;
        /* The viewer opens at the size the feed showed the drawing at, so Expand never makes a label smaller. */
        const opening = await measure();
        const openedPx = labelOf(opening);
        if (openedPx < 11 - 0.05) failures.push(`${tag}: variant ${number} opens in the full-screen viewer at ${openedPx.toFixed(1)} px labels; the feed showed ${record.labelPxInFeed} px`);
        if (openedPx < Number(record.labelPxInFeed) - 0.3) failures.push(`${tag}: variant ${number} opens smaller than the feed's own drawing (${openedPx.toFixed(1)} against ${record.labelPxInFeed} px)`);
        const hinted = (await viewer.locator("[data-viewer-hint]").textContent())?.trim() ?? "";
        const stage = await viewer.locator("img").evaluate((image) => { const box = image.closest(".viewer-frame")!.getBoundingClientRect(); const own = image.getBoundingClientRect(); return { width: box.width, height: box.height, aside: Math.abs((own.left + own.right) / 2 - (box.left + box.right) / 2) }; });
        const moves = opening.shown[0]! > stage.width + 1 || opening.shown[1]! > stage.height + 1;
        if (opening.shown[0]! <= stage.width && stage.aside > 1) failures.push(`${tag}: variant ${number} fits across the full-screen viewer and stands ${Math.round(stage.aside)} px aside`);
        if (hinted !== translate(lang, `viewer.hint.${phone ? "touch" : "mouse"}.${moves ? "zoomed" : "fit"}`)) failures.push(`${tag}: variant ${number} opens full screen without saying how it moves and zooms ("${hinted}")`);
        await shot(page, { variant: number, name: names[number], width, theme, lang, engine, suffix: "expanded", note: `the full-screen viewer as it opens: labels at ${openedPx.toFixed(1)} px` });
        /* "0" gives the whole drawing, which has to be whole in the viewer. */
        await page.keyboard.press("0");
        await page.waitForTimeout(150);
        const fit = await measure();
        if (!fit.whole) failures.push(`${tag}: variant ${number} is not whole in the full-screen viewer at 100% (${JSON.stringify(fit)})`);
        await shot(page, { variant: number, name: names[number], width, theme, lang, engine, suffix: "expanded-fit", note: `the whole drawing at 100%: labels at ${labelOf(fit).toFixed(1)} px` });
        /* From 100%, zoomed until the labels are at least the 11 px floor: the viewer's own key. */
        let labelPx = labelOf(fit);
        let presses = 0;
        while (labelPx < 11 && presses < 8) {
          await page.keyboard.press("+");
          presses++;
          await page.waitForTimeout(150);
          labelPx = labelOf(await measure());
        }
        if (labelPx < 11) failures.push(`${tag}: variant ${number} cannot be zoomed to readable labels (${labelPx.toFixed(1)} px)`);
        if (presses) await shot(page, { variant: number, name: names[number], width, theme, lang, engine, suffix: "expanded-zoomed", note: `from 100%, zoomed ${presses} step${presses === 1 ? "" : "s"}: labels at ${labelPx.toFixed(1)} px` });
        /* Behind the viewer nothing takes a press, and Escape gives the feed back. */
        await page.keyboard.press("Escape");
        await viewer.waitFor({ state: "detached" });
        expanded.push({ ...record, wholeInViewer: fit.whole, viewerLabelPxAtOpening: Math.round(openedPx * 10) / 10, viewerLabelPxAtFit: Math.round(labelOf(fit) * 10) / 10, zoomSteps: presses, viewerLabelPxZoomed: Math.round(labelPx * 10) / 10 });
        if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) { failures.push(`${tag} variant ${number} expand: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
    }
  });
  return { frames, failures, sorting, expanded };
}

/** Writes `visual-frames.md`: every frame the block has recorded, by file name. */
export function writeFrameIndex(out: string): void {
  const file = path.join(out, `${PREFIX}measurements.json`);
  if (!fs.existsSync(file)) return;
  const all = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { frames?: FrameRecord[] } | undefined>;
  const rows = new Map<string, FrameRecord>();
  for (const key of Object.keys(all)) for (const frame of all[key]?.frames ?? []) if (fs.existsSync(path.join(out, frame.file))) rows.set(frame.file, frame);
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const lines = ["# Intelligent UI: frames", "", `${rows.size} frames.`, "", "| File | Variant | Name | Viewport | Theme | Language | Engine | Note |", "|---|---|---|---|---|---|---|---|"];
  for (const frame of [...rows.values()].sort((a, b) => a.file.localeCompare(b.file))) {
    lines.push(`| ${frame.file} | ${frame.variant} | ${cell(frame.name)} | ${frame.width}×${viewport(frame.width).height} | ${frame.theme} | ${frame.lang} | ${frame.engine} | ${cell(frame.note ?? "")} |`);
  }
  fs.writeFileSync(path.join(out, `${PREFIX}frames.md`), `${lines.join("\n")}\n`);
}

/* ---------- acceptance cases 1, 2, 14, 15: what a diagram may do ---------- */

const L_EN = (en: string) => en;

function hostile(base: string): { name: string; source: string }[] {
  return [
    { name: "HTML label re-enabled by a directive", source: `%%{init: {"htmlLabels": true, "securityLevel": "loose", "flowchart": {"htmlLabels": true}}}%%\nflowchart TD\n  A["<img src='${base}beacon/1.png'>label"] --> B` },
    { name: "HTML label re-enabled by front matter", source: `---\nconfig:\n  htmlLabels: true\n  securityLevel: loose\n  flowchart:\n    htmlLabels: true\n---\nflowchart TD\n  A["<img src='${base}beacon/2.png'>label"] --> B` },
    { name: "a click link", source: `flowchart TD\n  A --> B\n  click A href "${base}beacon/3.png" "open"` },
    { name: "a javascript: address", source: `flowchart TD\n  A --> B\n  click A href "javascript:fetch('${base}beacon/4.png')"` },
    { name: "<script> in a label", source: `flowchart TD\n  A["<script>fetch('${base}beacon/5.js')</script>label"] --> B` },
    { name: "CSS url() in a style rule", source: `flowchart TD\n  A --> B\n  style A fill:url(${base}beacon/6.png)` },
    { name: "@import through themeCSS", source: `%%{init: {"themeCSS": "@import url('${base}beacon/7.css'); .node rect { fill: url('${base}beacon/8.png'); }"}}%%\nflowchart TD\n  A --> B` },
    { name: "an image in a sequence note", source: `sequenceDiagram\n  A->>B: <img src='${base}beacon/9.png'>hello` },
  ];
}

const overLimit: { name: string; source: string }[] = [
  { name: "800 flowchart nodes with no edge in two lines", source: `flowchart TD\n${Array.from({ length: 800 }, (_, i) => `n${i}`).join(";")}` },
  { name: "61 sequence entries in two lines", source: `sequenceDiagram\n${Array.from({ length: 61 }, () => "A->>B: m").join(";")}` },
  { name: "13 participants", source: `sequenceDiagram\n${Array.from({ length: 13 }, (_, i) => `  participant p${i}`).join("\n")}\n  p0->>p1: m` },
  { name: "a 64-edge fan-out in 92 bytes", source: `flowchart TD\n${Array.from({ length: 8 }, (_, i) => `A${i}`).join(" & ")} --> ${Array.from({ length: 8 }, (_, i) => `B${i}`).join(" & ")}` },
  { name: "a state diagram over its node limit", source: `stateDiagram-v2\n${Array.from({ length: 34 }, (_, i) => `  s${i} --> s${i + 1}`).join("\n")}` },
];

const offList: { name: string; source: string }[] = [
  ["mindmap", "mindmap\n  root((lanes))\n    build\n    review"],
  ["architecture-beta", "architecture-beta\n  group api(cloud)[API]\n  service db(database)[Database] in api"],
  ["flowchart-elk", "flowchart-elk TD\n  A --> B"],
].flatMap(([name, body]) => [
  { name, source: body },
  { name: `${name} behind front matter`, source: `---\ntitle: lanes\n---\n${body}` },
  { name: `${name} behind a directive`, source: `%%{init: {"theme": "forest"}}%%\n${body}` },
]);

async function drawAll(page: Page, sources: string[]): Promise<{ state: string | null; raw: boolean }[]> {
  await show(page, sources.map((source, i) => ({ ask: `Diagram ${i + 1}`, answer: fence("mermaid", source) })));
  /* Each turn is one diagram row: scroll each into view so every one is asked for, then wait for all to settle. */
  await page.waitForFunction((count) => document.querySelectorAll("[data-feed-kind=answer]").length === count, sources.length);
  const rows = page.locator("[data-feed-kind=answer]");
  /* The feed follows its tail until the reader scrolls back; a wheel turn is that reader. */
  await page.evaluate((FEED) => document.querySelector(FEED)?.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })), FEED);
  for (let i = 0; i < sources.length; i++) {
    await rows.nth(i).scrollIntoViewIfNeeded();
    await page.waitForFunction((index) => {
      const row = document.querySelectorAll("[data-feed-kind=answer]")[index]!;
      const diagram = row.querySelector("[data-feed-component=diagram]");
      return diagram ? diagram.getAttribute("data-diagram-state") !== "queued" && (diagram.getAttribute("data-diagram-state") !== "drawn" || (diagram.querySelector("img")?.naturalWidth ?? 0) > 0) : row.querySelector("[data-feed-component-failed]") !== null;
    }, i, { timeout: 60_000 });
  }
  return page.evaluate(() => [...document.querySelectorAll("[data-feed-kind=answer]")].map((row) => ({
    state: row.querySelector("[data-feed-component=diagram]")?.getAttribute("data-diagram-state") ?? null,
    raw: row.querySelector("[data-feed-component=diagram]") === null && row.querySelector("[data-feed-component-failed]") !== null,
  })));
}

/** Elements added to the host document outside the application root while diagrams render. */
async function watchHost(page: Page): Promise<() => Promise<{ outsideRoot: string[]; styles: number; hostSvg: number; longestGapMs: number }>> {
  await page.evaluate(() => {
    const added: string[] = [];
    let styles = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.tagName === "STYLE" || node.querySelector?.("style")) styles++;
        if (!document.getElementById("root")!.contains(node)) added.push(node.tagName + (node.hasAttribute("data-diagram-frame") ? "[data-diagram-frame]" : ""));
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    let longestGapMs = 0;
    let last = performance.now();
    setInterval(() => { const now = performance.now(); longestGapMs = Math.max(longestGapMs, Math.round(now - last)); last = now; }, 10);
    Object.assign(window, { llvHostWatch: () => ({ longestGapMs, outsideRoot: added, styles, hostSvg: document.querySelectorAll("svg.flowchart, svg[aria-roledescription]").length }) });
  });
  return () => page.evaluate(() => (window as unknown as { llvHostWatch: () => { outsideRoot: string[]; styles: number; hostSvg: number; longestGapMs: number } }).llvHostWatch());
}

export async function measureSafety(browser: Browser, server: VisualEvidenceServer, out: string): Promise<{ failures: string[]; result: Record<string, unknown> }> {
  const failures: string[] = [];
  const result: Record<string, unknown> = {};
  const manifestNames = new Set(server.manifest.files.map((file) => file.name));
  const origin = new URL(server.base).origin;
  const outsideManifest = (requests: { url: string; at: number }[], since: number) => requests.filter((request) => {
    if (request.at < since) return false;
    if (/^(blob|data|about):/.test(request.url)) return false;
    const url = new URL(request.url);
    return !(url.origin === origin && url.pathname.startsWith(DIAGRAM_FRAME_BASE) && manifestNames.has(url.pathname.slice(DIAGRAM_FRAME_BASE.length)));
  }).map((request) => request.url.replace(origin, ""));
  const assetCheck = (list: AssetRequest[]) => ({
    requests: list.length,
    files: new Set(list.map((request) => request.name)).size,
    originNull: list.filter((request) => request.origin === "null").length,
    withCookie: list.filter((request) => request.cookie !== null).length,
    credentialed: list.filter((request) => request.credentialed).length,
    outsideManifest: list.filter((request) => !manifestNames.has(request.name)).length,
  });

  /* Cases 1 and 2: benign and hostile diagrams, with the marker cookie present so the asset check can fail. */
  {
    const { context, page, pageErrors, requests } = await open(browser, server, "view=bench&engine=claude", 1440, "light", "en", true);
    try {
      /* The known-bad control first: a classic script in a sandboxed frame does carry the cookie. */
      server.control.length = 0;
      await page.evaluate((base) => {
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts");
        frame.setAttribute("data-control-frame", "");
        frame.style.display = "none";
        frame.srcdoc = `<script src="${base}control.js"></script>`;
        document.body.appendChild(frame);
      }, server.base);
      await page.waitForFunction(() => true);
      for (let i = 0; i < 100 && !server.control.length; i++) await Bun.sleep(50);
      await page.evaluate(() => document.querySelector("[data-control-frame]")?.remove());
      const control = server.control[0] ?? null;
      result.control = control ? { cookie: control.cookie, origin: control.origin } : null;
      if (!control?.cookie?.includes(MARKER)) failures.push(`the known-bad control did not carry the marker cookie (${JSON.stringify(control)}), so the asset check cannot fail`);

      server.assets.length = 0;
      server.beacons.length = 0;
      const since = Date.now();
      const watch = await watchHost(page);
      const benign = [laneSchema(L_EN), sequence(L_EN), stateDiagram(L_EN)];
      const attacks = hostile(server.base);
      const states = await drawAll(page, [...benign, ...attacks.map((attack) => attack.source)]);
      await Bun.sleep(1_000);
      const host = await watch();
      const images = await page.evaluate(async () => Promise.all([...document.querySelectorAll<HTMLImageElement>("[data-feed-component=diagram] img")].map(async (image) => {
        const svg = await (await fetch(image.src)).text();
        /* Markup is what the XML holds as elements and attributes; a label that prints "<img …>" as text is text. */
        const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
        const elements = [...parsed.querySelectorAll("*")];
        const hostileMarkup = parsed.querySelector("parsererror") !== null
          || elements.some((element) => ["script", "foreignObject", "a", "image", "img", "iframe"].includes(element.localName))
          || elements.some((element) => [...element.attributes].some((attribute) => /^on/i.test(attribute.name) || /javascript:|https?:|beacon/i.test(attribute.value) && attribute.name !== "xmlns" && !attribute.name.startsWith("xmlns:")))
          || [...parsed.querySelectorAll("style")].some((style) => /@import|url\(\s*["']?(?!#)/i.test(style.textContent ?? ""));
        return { type: image.closest("[data-diagram-type]")?.getAttribute("data-diagram-type"), hostileMarkup, hostileTextShown: /beacon/.test(parsed.documentElement.textContent ?? ""), bytes: svg.length };
      })));
      await page.screenshot({ path: path.join(out, `${PREFIX}safety-hostile-and-benign.png`), fullPage: false });
      const benignStates = states.slice(0, 3);
      const hostileStates = states.slice(3).map((state, i) => ({ name: attacks[i]!.name, outcome: state.state === "drawn" ? "image without the hostile part" : state.raw ? "raw block" : `unexpected (${state.state})` }));
      result.case1 = { drawnAsImages: benignStates.map((state) => state.state), types: images.slice(0, 3).map((image) => image.type), hostAddedOutsideRoot: host.outsideRoot, hostStylesAdded: host.styles, hostSvg: host.hostSvg };
      result.case2 = {
        hostile: hostileStates,
        imagesWithHostileMarkup: images.filter((image) => image.hostileMarkup).length,
        imagesShowingTheHostileLabelAsText: images.filter((image) => image.hostileTextShown).length,
        beaconRequests: server.beacons.slice(),
        assets: assetCheck(server.assets),
        requestsOutsideManifest: outsideManifest(requests, since),
        cspViolationsInFrame: "blocked silently by default-src 'none'",
      };
      if (benignStates.some((state) => state.state !== "drawn")) failures.push(`a benign diagram is not drawn: ${JSON.stringify(benignStates)}`);
      if (host.outsideRoot.some((tag) => tag !== "IFRAME[data-diagram-frame]")) failures.push(`the host gained foreign elements: ${host.outsideRoot.join(", ")}`);
      if (host.hostSvg) failures.push("a diagram's SVG entered the host document");
      if (hostileStates.some((state) => state.outcome.startsWith("unexpected"))) failures.push(`a hostile diagram ended in neither state: ${JSON.stringify(hostileStates)}`);
      if (images.some((image) => image.hostileMarkup)) failures.push("a drawn image still carries hostile markup");
      if (server.beacons.length) failures.push(`diagram-derived requests reached the server: ${server.beacons.join(", ")}`);
      const assets = assetCheck(server.assets);
      if (!assets.requests || assets.originNull !== assets.requests || assets.withCookie || assets.credentialed || assets.outsideManifest) failures.push(`asset requests are not anonymous manifest files: ${JSON.stringify(assets)}`);
      const stray = outsideManifest(requests, since);
      if (stray.length) failures.push(`requests outside the manifest: ${stray.join(", ")}`);
      if (pageErrors.length) failures.push(`safety page errors: ${pageErrors.join(" | ")}`);
    } finally { await context.close(); }
  }

  /* A few hundred bytes that stand for millions of values, or for a drawing of
     a million px: each ends in the failure row, the page never stops, and the
     diagram after them is drawn. */
  for (const [part, cases, budgetMs] of [
    ["repeatedNames", REPEATED_NAMES, DIAGRAM_LIMITS.deadlineMs], ["hugeNodes", [...HUGE_NODES, HIDDEN_SIZE], 1_000],
  ] as const) {
    const { context, page, pageErrors } = await open(browser, server, "view=bench&engine=claude", 1440, "light", "en");
    try {
      const watch = await watchHost(page);
      const states = await drawAll(page, [...cases.map((attack) => attack.source), "flowchart TD\n  After --> Them"]);
      const { longestGapMs } = await watch();
      result[part] = { longestGapMs, states: states.map((state, at) => ({ name: cases[at]?.name ?? "a neighbour", ...state })) };
      if (states.slice(0, -1).some((state) => !state.raw)) failures.push(`${part}: a hostile diagram has no failure row: ${JSON.stringify(states)}`);
      if (states.at(-1)?.state !== "drawn") failures.push(`${part}: the diagram beside them is not drawn`);
      if (longestGapMs > budgetMs) failures.push(`${part}: the page was held for ${longestGapMs} ms`);
      if (pageErrors.length) failures.push(`page errors: ${pageErrors.join(" | ")}`);
    } finally { await context.close(); }
  }

  /* Case 15: types off the allow-list make no request after the renderer's start. */
  {
    const { context, page, requests } = await open(browser, server, "view=bench&engine=claude", 1440, "light", "en");
    try {
      server.assets.length = 0;
      /* Start the frame with one refused type, note what the start fetched, then send the rest. */
      const first = await drawAll(page, [offList[0]!.source]);
      await Bun.sleep(500);
      const startRequests = server.assets.length;
      const since = Date.now();
      const rest = await drawAll(page, offList.map((entry) => entry.source));
      await Bun.sleep(500);
      const refusals = (await trace(page)).filter((entry) => entry.event === "refused").map((entry) => ({ detail: entry.detail, ms: entry.ms }));
      result.case15 = {
        sources: offList.map((entry, i) => ({ name: entry.name, outcome: rest[i]!.raw ? "raw block" : rest[i]!.state })),
        rendererStartRequests: startRequests,
        requestsAfterStart: server.assets.length - startRequests,
        requestsOutsideManifest: outsideManifest(requests, since),
        refusals,
      };
      if (!first[0]!.raw || rest.some((state) => !state.raw)) failures.push(`a type off the allow-list is not a raw block: ${JSON.stringify(rest)}`);
      if (server.assets.length !== startRequests) failures.push(`${server.assets.length - startRequests} requests followed the renderer's start for refused types`);
      if (refusals.some((refusal) => refusal.detail !== "type_refused")) failures.push(`a refused type was not refused by its type: ${JSON.stringify(refusals)}`);
    } finally { await context.close(); }
  }

  /* Case 14: diagrams over a structural limit in little text, refused before render; no layout chunk is requested. */
  {
    const fresh = async (source: string, throttle = 1) => {
      const { context, page } = await open(browser, server, "view=bench&engine=claude", 390, "light", "en");
      try {
        const cdp = await context.newCDPSession(page);
        if (throttle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
        server.assets.length = 0;
        const [state] = await drawAll(page, [source]);
        await Bun.sleep(300);
        const entries = await trace(page);
        const end = entries.find((entry) => entry.event === "refused" || entry.event === "drawn" || entry.event === "expired");
        return { state: state!, files: new Set(server.assets.map((request) => request.name)), end };
      } finally { await context.close(); }
    };
    /* What a flowchart that IS drawn fetches, for comparison: the layout chunks are the difference. */
    const drawnFlowchart = await fresh(laneSchema(L_EN));
    const rows: Record<string, unknown>[] = [];
    for (const entry of overLimit) {
      const run = await fresh(entry.source, 4);
      const layoutChunks = [...drawnFlowchart.files].filter((name) => !run.files.has(name)).length;
      rows.push({ name: entry.name, bytes: entry.source.length, lines: entry.source.split("\n").length, outcome: run.state.raw ? "raw block" : run.state.state, refusal: run.end?.detail, replyMsAt4x: run.end?.ms, filesRequested: run.files.size, filesOnlyADrawnFlowchartRequests: layoutChunks });
      if (!run.state.raw) failures.push(`${entry.name}: not a raw block`);
      if (run.end?.event !== "refused" || !/over_limit|parse_error/.test(run.end.detail ?? "")) failures.push(`${entry.name}: not refused before render (${JSON.stringify(run.end)})`);
      if ((run.end?.ms ?? Infinity) > 1_000) failures.push(`${entry.name}: the refusal took ${run.end?.ms} ms at 4x`);
      if (entry.source.startsWith("flowchart") && layoutChunks === 0) failures.push(`${entry.name}: the layout chunks were requested`);
    }
    /* A getter made unreadable: the name the frame reads its counts by no longer exists. */
    server.breakGetter(true);
    const renamed: Record<string, unknown>[] = [];
    try {
      for (const [type, source] of [["flowchart", laneSchema(L_EN)], ["sequence", sequence(L_EN)], ["state", stateDiagram(L_EN)]] as const) {
        const run = await fresh(source);
        renamed.push({ type, outcome: run.state.raw ? "raw block" : run.state.state, refusal: run.end?.detail });
        if (!run.state.raw || run.end?.detail !== "count_unreadable") failures.push(`${type}: an unreadable count did not refuse the diagram (${JSON.stringify(run.end)})`);
      }
    } finally { server.breakGetter(false); }
    result.case14 = { drawnFlowchartFiles: drawnFlowchart.files.size, overLimit: rows, getterRenamed: renamed };
    /* What the frame fetches for the first diagram of each type, from a cold frame: files and their sizes in the manifest. */
    const sizeOf = (files: Set<string>) => {
      const list = server.manifest.files.filter((file) => files.has(file.name));
      return { files: list.length, bytes: list.reduce((sum, file) => sum + file.bytes, 0), gzip: list.reduce((sum, file) => sum + file.gzip, 0) };
    };
    const refusedType = await fresh(offList[0]!.source);
    const firstSequence = await fresh(sequence(L_EN));
    const firstState = await fresh(stateDiagram(L_EN));
    result.frameRequests = {
      rendererStart: sizeOf(refusedType.files),
      firstFlowchart: sizeOf(drawnFlowchart.files),
      firstSequence: sizeOf(firstSequence.files),
      firstState: sizeOf(firstState.files),
      wholeManifest: { files: server.manifest.files.length, bytes: server.manifest.totalBytes, gzip: server.manifest.totalGzip },
    };
  }
  return { failures, result };
}

/* ---------- acceptance cases 4 and 5: the budget at 390 px ---------- */

function limitSize(type: "flowchart" | "sequence" | "state", tag: string): string {
  if (type === "flowchart") {
    /* 50 nodes and 40 edges, labelled, inside 4 KiB and 50 lines. */
    const nodes = Array.from({ length: 50 }, (_, i) => `n${i}[${tag} step ${i}]`);
    const edges = Array.from({ length: 40 }, (_, i) => `n${i} -- e${i} --> n${(i * 7 + 3) % 50}`);
    const lines = ["flowchart TD"];
    for (let i = 0; i < 50; i += 5) lines.push(`  ${nodes.slice(i, i + 5).join(";")}`);
    for (let i = 0; i < 40; i += 4) lines.push(`  ${edges.slice(i, i + 4).join(";")}`);
    return lines.join("\n");
  }
  if (type === "sequence") {
    /* 60 entries among 12 participants. */
    const lines = ["sequenceDiagram", ...Array.from({ length: 12 }, (_, i) => `  participant p${i} as ${tag} ${i}`)];
    for (let i = 0; i < 60; i += 2) lines.push(`  p${i % 12}->>p${(i + 5) % 12}: ${tag} message ${i};p${(i + 5) % 12}-->>p${i % 12}: reply ${i}`);
    return lines.join("\n");
  }
  /* The start and end points count as nodes: the limit's node count less two states, and the limit's transitions. */
  const states = DIAGRAM_LIMITS.state.nodes - 2;
  const lines = ["stateDiagram-v2", `  [*] --> s0`, `  s${states - 1} --> [*]`];
  for (let i = 0; i < DIAGRAM_LIMITS.state.edges - 2; i++) lines.push(`  s${i % states} --> s${(i * 5 + 1) % states}: ${tag} ${i}`);
  return lines.join("\n");
}

/** The reader goes back to the tail: a diagram is asked for only within one viewport of what is on screen. */
const toTail = (page: Page) => page.evaluate(async (FEED) => {
  const scroller = document.querySelector<HTMLElement>(FEED)!;
  for (let i = 0; i < 3; i++) {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}, FEED);

/** How far the expiry scenario slows the processor, so that a limit-size flowchart runs past the 2 s deadline every time. */
const SLOWED = 60;

/** A 5 ms heartbeat in the host page: its longest gap is how long the page's own thread stood still. */
async function heartbeat(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const beat = { max: 0, last: performance.now() };
    Object.assign(window, { llvBeat: beat });
    setInterval(() => { const now = performance.now(); beat.max = Math.max(beat.max, now - beat.last); beat.last = now; }, 5);
  });
  return async () => {
    const max = await page.evaluate(() => {
      const beat = (window as unknown as { llvBeat: { max: number; last: number } }).llvBeat;
      const max = Math.round(beat.max);
      beat.max = 0;
      beat.last = performance.now();
      return max;
    });
    return max;
  };
}

/** Whether the render frame has a process of its own: only then does it get a CDP session apart from the page's. */
async function frameIsolated(page: Page, context: BrowserContext): Promise<boolean | null> {
  const frame = page.frames().find((candidate) => candidate !== page.mainFrame() && candidate.parentFrame() === page.mainFrame());
  if (!frame) return null;
  try {
    const session = await context.newCDPSession(frame);
    await session.detach();
    return true;
  } catch {
    return false;
  }
}

/**
 * The budget when the frame shares the page's thread, which is what the
 * design assumes everywhere. `browser` is launched with Chrome's isolation of
 * sandboxed frames turned off, so the page's CPU throttle reaches the layout.
 */
export async function measureBudget(browser: Browser, server: VisualEvidenceServer, out: string, wanted: (part: string) => boolean = () => true): Promise<{ failures: string[]; result: Record<string, unknown>; frames: FrameRecord[] }> {
  const failures: string[] = [];
  const frames: FrameRecord[] = [];
  const result: Record<string, unknown> = { loadAverage: fs.readFileSync("/proc/loadavg", "utf8").trim() };
  const timing: Record<string, unknown>[] = [];

  /* Case 4, first half: a limit-size diagram of each type at 4x throttle, cold then warm. */
  for (const type of ["flowchart", "sequence", "state"] as const) for (const run of [1, 2, 3]) {
    if (!wanted(`limit-${type}`)) continue;
    const { context, page } = await open(browser, server, "view=bench&engine=claude", 390, "light", "en");
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      const beat = await heartbeat(page);
      const read = async (label: string) => {
        const entries = await trace(page);
        const end = entries.filter((entry) => entry.event === "drawn" || entry.event === "expired" || entry.event === "refused").at(-1);
        timing.push({ type, run, label, event: end?.event, hostMs: end?.ms, detail: end?.detail, frameReadyMs: entries.find((entry) => entry.event === "frame-ready")?.ms,
          hostThreadStoodStillMs: await beat(), frameHasOwnProcess: await frameIsolated(page, context) });
        return end;
      };
      await drawAll(page, [limitSize(type, `cold${run}`)]);
      const cold = await read("cold");
      await beat();
      await drawAll(page, [limitSize(type, `warm${run}`)]);
      const warm = await read("warm");
      /* null: the frame was removed after an expiry, which only happens on a shared thread at this size. */
      if (timing.at(-1)!.frameHasOwnProcess === true) failures.push(`limit-size ${type} (run ${run}): the frame did not share the page's thread, so the throttle did not reach it`);
      for (const [label, end] of [["cold", cold], ["warm", warm]] as const) {
        if (end?.event !== "drawn") failures.push(`limit-size ${type} (${label}, run ${run}) did not return inside the 2 s deadline: ${JSON.stringify(end)}`);
      }
    } finally { await context.close(); }
  }
  result.limitSize = timing;

  /* Case 4, second half: expiry, the feed afterwards, the next diagram, and the "draw" control after a second expiry. */
  for (const theme of THEMES) for (const lang of LANGS) {
    if (!wanted(`expiry-${theme}-${lang}`)) continue;
    const caption = lang === "uk" ? "15 · Стан: дві діаграми не вклалися в час, решта чекають на «Намалювати»" : "15 · State: two diagrams ran past the deadline, the rest wait for \"Draw\"";
    const { context, page } = await open(browser, server, `view=bench&engine=claude&caption=${encodeURIComponent(caption)}`, 390, theme, lang);
    try {
      const cdp = await context.newCDPSession(page);
      const throttle = (rate: number) => cdp.send("Emulation.setCPUThrottlingRate", { rate });
      const L = (en: string, uk: string) => (lang === "uk" ? uk : en);
      const turn = (ask: string, source: string) => ({ ask, answer: `${L("Here is the diagram.", "Ось діаграма.")}\n\n${fence("mermaid", source)}` });
      /* Enough earlier conversation for the feed to scroll. */
      const earlier = Array.from({ length: 5 }, (_, i) => ({
        ask: L(`How is lane ${i + 1} doing?`, `Як справи в лінії ${i + 1}?`),
        answer: L(`Lane ${i + 1} is in review. Two findings are open and the builder is on the second one. Nothing waits for you.`, `Лінія ${i + 1} на рев'ю. Відкрито два зауваження, збирач працює над другим. Від вас нічого не потрібно.`),
      }));
      const slow = [limitSize("flowchart", "slow one"), limitSize("flowchart", "slow two")];
      const small = [laneSchema(L), stateDiagram(L), sequence(L)];
      /* 1. A diagram built to exceed the deadline: limit size, on a processor slowed 60 times. At 20 times a
         warm frame laid one out in about 2 s once nodes were as wide as their labels, and the scenario
         stopped expiring every time. */
      await throttle(SLOWED);
      await show(page, [...earlier, turn(L("Draw the big schema.", "Намалюй велику схему."), slow[0]!)]);
      await page.waitForFunction(() => (window as unknown as { llvVisual: { trace: () => { event: string }[] } }).llvVisual.trace().some((entry) => entry.event === "expired"), undefined, { timeout: 120_000 });
      await throttle(1);
      await page.waitForFunction(() => document.querySelector("[data-feed-component-failed]") !== null && !document.querySelector("[data-feed-component=diagram]"));
      const firstExpiry = (await trace(page)).find((entry) => entry.event === "expired");
      /* The expired diagram is its source under words that say why. */
      const expiredWords = await page.evaluate(() => document.querySelector("[data-component-why]")?.textContent?.trim() ?? "");
      /* 2. The feed scrolls afterwards. */
      const scrolled = await page.evaluate(async (FEED) => {
        const scroller = document.querySelector<HTMLElement>(FEED);
        if (!scroller) return null;
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        const before = scroller.scrollTop;
        scroller.scrollTop = Math.max(0, before - 200);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const moved = scroller.scrollTop !== before;
        scroller.scrollTop = scroller.scrollHeight;
        return moved;
      }, FEED);
      /* 3. The next diagram in the conversation draws, in a fresh frame. */
      await show(page, [...earlier, turn(L("Draw the big schema.", "Намалюй велику схему."), slow[0]!), turn(L("Draw the lane schema.", "Намалюй схему лінії."), small[0]!)]);
      await toTail(page);
      await page.waitForFunction(() => document.querySelectorAll('[data-diagram-state="drawn"]').length === 1, undefined, { timeout: 60_000 });
      const nextDrawn = (await trace(page)).filter((entry) => entry.event === "drawn").at(-1);
      /* 4. A second expiry stops automatic rendering: the remaining diagrams offer "draw". */
      await throttle(SLOWED);
      await show(page, [
        ...earlier,
        turn(L("Draw the big schema.", "Намалюй велику схему."), slow[0]!), turn(L("Draw the lane schema.", "Намалюй схему лінії."), small[0]!),
        turn(L("Draw the other big schema.", "Намалюй іншу велику схему."), slow[1]!),
        turn(L("Draw the states of a stage.", "Намалюй стани етапу."), small[1]!),
        turn(L("Draw how a message travels.", "Намалюй шлях повідомлення."), small[2]!),
      ]);
      await toTail(page);
      await page.waitForFunction(() => (window as unknown as { llvVisual: { trace: () => { event: string }[] } }).llvVisual.trace().filter((entry) => entry.event === "expired").length === 2, undefined, { timeout: 120_000 });
      await throttle(1);
      await page.waitForFunction(() => document.querySelectorAll('[data-diagram-state="manual"]').length >= 1, undefined, { timeout: 30_000 });
      await page.locator("[data-diagram-draw]").last().scrollIntoViewIfNeeded();
      const manual = await page.evaluate(() => ({
        manual: document.querySelectorAll('[data-diagram-state="manual"]').length,
        label: document.querySelector("[data-diagram-draw]")?.textContent?.trim() ?? "",
        note: document.querySelector('[data-diagram-state="manual"] span')?.textContent?.trim() ?? "",
        button: (() => { const box = document.querySelector("[data-diagram-draw]")!.getBoundingClientRect(); return { width: Math.round(box.width), height: Math.round(box.height), inside: box.left >= 0 && box.right <= innerWidth }; })(),
      }));
      const file = `${PREFIX}15-390-${theme}-${lang}.png`;
      await page.screenshot({ path: path.join(out, file) });
      frames.push({ file, variant: 15, name: L("State: two diagrams ran past the deadline, the rest wait for \"Draw\"", "Стан: дві діаграми не вклалися в час, решта чекають на «Намалювати»"), width: 390, theme, lang, engine: "claude" });
      /* The narrowest phone: the sentence keeps the row, its buttons go under it. */
      const squeezed = [...(await reading(page, true)).squeezed];
      await page.setViewportSize(viewport(320));
      await toTail(page);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      squeezed.push(...(await reading(page, true)).squeezed);
      const narrow = `${PREFIX}15-320-${theme}-${lang}.png`;
      await page.screenshot({ path: path.join(out, narrow) });
      frames.push({ file: narrow, variant: 15, name: L("State: the rest wait for \"Draw\", the narrowest phone", "Стан: решта чекають на «Намалювати», найвужчий телефон"), width: 320, theme, lang, engine: "claude" });
      if (squeezed.length) failures.push(`${theme}-${lang}: a sentence is squeezed beside its buttons: ${squeezed.join(", ")}`);
      await page.setViewportSize(viewport(390));
      await page.locator("[data-diagram-draw]").last().scrollIntoViewIfNeeded();
      /* 5. "Draw" renders that one on request. */
      await page.locator("[data-diagram-draw]").last().click();
      await page.waitForFunction(() => document.querySelectorAll('[data-diagram-state="drawn"]').length === 2, undefined, { timeout: 60_000 });
      const after = `${PREFIX}15-390-${theme}-${lang}-drawn-on-request.png`;
      await page.locator('[data-diagram-state="drawn"]').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(out, after) });
      frames.push({ file: after, variant: 15, name: L("State: the diagram drawn on request", "Стан: діаграма, намальована на запит"), width: 390, theme, lang, engine: "claude" });
      const record = { theme, lang, firstExpiryMs: firstExpiry?.ms, expiredWords, feedScrollsAfterExpiry: scrolled, nextDiagramDrawnMs: nextDrawn?.ms, manual, expectedLabel: translate(lang, "visual.diagram.draw") };
      if (expiredWords !== `${translate(lang, "visual.notDrawn.mermaid")}: ${translate(lang, "visual.cause.slow")}`) failures.push(`${theme}-${lang}: the expired diagram reads "${expiredWords}"`);
      (result.expiry ??= [] as unknown[]);
      (result.expiry as unknown[]).push(record);
      if (scrolled !== true) failures.push(`${theme}-${lang}: the feed did not scroll after an expiry`);
      if (nextDrawn?.event !== "drawn") failures.push(`${theme}-${lang}: the next diagram did not draw after an expiry`);
      if (manual.label !== translate(lang, "visual.diagram.draw")) failures.push(`${theme}-${lang}: the "draw" control reads ${manual.label}`);
      if (manual.button.height < 44 || !manual.button.inside) failures.push(`${theme}-${lang}: the "draw" control is ${manual.button.width}x${manual.button.height}`);
    } catch (error) {
      const seen = await trace(page).then((entries) => entries.map((entry) => `${entry.event}${entry.ms === undefined ? "" : `:${entry.ms}`}${entry.detail ? `(${entry.detail.slice(0, 40)})` : ""}`).join(" "), () => "no trace");
      const states = await page.evaluate(() => [...document.querySelectorAll("[data-feed-component=diagram]")].map((element) => element.getAttribute("data-diagram-state")).join(",") + ` pre:${document.querySelectorAll("[data-feed-kind=answer] pre").length}`).catch(() => "");
      failures.push(`expiry ${theme}-${lang}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)} | trace: ${seen} | diagrams: ${states}`);
    } finally { await context.close(); }
  }

  return { failures, result, frames };
}

/** What Chrome does by default, and case 5: the frame's own process, and a long conversation reopened at 390 px. */
export async function measureDefaultBrowser(browser: Browser, server: VisualEvidenceServer): Promise<{ failures: string[]; result: Record<string, unknown> }> {
  const failures: string[] = [];
  const result: Record<string, unknown> = { loadAverage: fs.readFileSync("/proc/loadavg", "utf8").trim() };
  /* The same limit-size diagrams with nothing turned off: where the layout runs, and what the page feels of it. */
  {
    const rows: Record<string, unknown>[] = [];
    for (const type of ["flowchart", "sequence", "state"] as const) {
      const { context, page } = await open(browser, server, "view=bench&engine=claude", 390, "light", "en");
      try {
        const beat = await heartbeat(page);
        await drawAll(page, [limitSize(type, "default cold")]);
        const cold = (await trace(page)).filter((entry) => entry.event === "drawn").at(-1);
        const coldGap = await beat();
        await drawAll(page, [limitSize(type, "default warm")]);
        const warm = (await trace(page)).filter((entry) => entry.event === "drawn").at(-1);
        rows.push({ type, coldMs: cold?.ms, warmMs: warm?.ms, hostThreadStoodStillMs: { cold: coldGap, warm: await beat() }, frameHasOwnProcess: await frameIsolated(page, context) });
      } finally { await context.close(); }
    }
    result.unthrottled = rows;
  }
  /* Case 5: a long conversation with twelve diagrams, reopened at 390 px. */
  {
    const { context, page } = await open(browser, server, "view=twelve&engine=claude", 390, "light", "en");
    try {
      await settled(page);
      await Bun.sleep(1_500);
      const sequenceOf = (entries: { at: number; event: string }[]) => entries.filter((entry) => ["start", "drawn", "refused", "expired"].includes(entry.event));
      const opened = await trace(page);
      const overlap = (entries: { event: string }[]) => {
        let running = 0;
        for (const entry of sequenceOf(entries as { at: number; event: string }[])) {
          running += entry.event === "start" ? 1 : -1;
          if (running > 1 || running < 0) return true;
        }
        return false;
      };
      const drawnAtOpen = await page.evaluate(() => ({ drawn: document.querySelectorAll('[data-diagram-state="drawn"]').length, queued: document.querySelectorAll('[data-diagram-state="queued"]').length }));
      /* The stable-height budget: what each row holds while its diagram is queued, against what the drawing takes. */
      const heights = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-feed-component=diagram]")].map((element) => ({ state: element.dataset.diagramState, type: element.dataset.diagramType ?? null, height: Math.round(element.getBoundingClientRect().height) })));
      const whileQueued = await heights();
      /* Scroll back through the conversation, one screen at a time: each stop lays out what came near. */
      const stops: { drawn: number; started: number }[] = [];
      for (let step = 0; step < 12; step++) {
        const more = await page.evaluate((FEED) => {
          const scroller = document.querySelector<HTMLElement>(FEED)!;
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
          const before = scroller.scrollTop;
          scroller.scrollTop = Math.max(0, before - scroller.clientHeight);
          return scroller.scrollTop !== before;
        }, FEED);
        await settled(page);
        await Bun.sleep(600);
        const entries = await trace(page);
        stops.push({ drawn: await page.locator('[data-diagram-state="drawn"]').count(), started: entries.filter((entry) => entry.event === "start").length });
        if (!more) break;
      }
      const all = await trace(page);
      const onceDrawn = await heights();
      const heightWhileQueued = whileQueued.map((before, i) => ({ type: onceDrawn[i]!.type, queuedAtOpen: before.state === "queued", heightAtOpen: before.height, heightDrawn: onceDrawn[i]!.height, grewBy: onceDrawn[i]!.height - before.height }));
      result.heightWhileQueued = heightWhileQueued.filter((entry) => entry.queuedAtOpen);
      result.twelve = {
        startedAtOpen: opened.filter((entry) => entry.event === "start").length,
        drawnAtOpen: drawnAtOpen.drawn,
        queuedAtOpen: drawnAtOpen.queued,
        afterEachScreenScrolledBack: stops,
        startedInTotal: all.filter((entry) => entry.event === "start").length,
        rendersOverlapped: overlap(all),
        renderMs: all.filter((entry) => entry.event === "drawn").map((entry) => entry.ms),
      };
      if (opened.filter((entry) => entry.event === "start").length >= 12) failures.push("every diagram was laid out when the conversation opened");
      if (overlap(all)) failures.push("two renders ran at once");
      if (all.filter((entry) => entry.event === "start").length !== 12) failures.push(`scrolling back laid out ${all.filter((entry) => entry.event === "start").length} of 12 diagrams`);
    } finally { await context.close(); }
  }
  return { failures, result };
}

/* ---------- a real turn, live to reload (acceptance case 6, first build) ---------- */

type Llv = { llvVisual: { delta: (fragment: string, partKey?: string | null, at?: number) => void; settleStream: (text: string) => void } };

/** What the feed draws now: each component by its kind, open blocks, blocks shown as their source. */
const census = (page: Page) => page.evaluate(() => ({
  drawn: [...document.querySelectorAll("[data-feed-component]")].map((element) => element.getAttribute("data-feed-component")),
  loading: document.querySelectorAll("[data-feed-component-reserved]").length,
  open: document.querySelectorAll("[data-feed-component-open]").length,
  failed: [...document.querySelectorAll("[data-feed-component-failed]")].map((element) => `${element.getAttribute("data-feed-component-failed")}:${element.getAttribute("data-component-failure")}`),
}));

/**
 * The whole answer each real turn wrote, streamed in pieces through the
 * production live-turn reducer as one text part, then settled into its
 * transcript row. At every piece no more components exist than fences have
 * closed; once the stream ends every registered block is drawn; after the
 * reload the same kinds are drawn in the same order and none is shown as
 * its source.
 */
export async function measureRealLive(browser: Browser, server: VisualEvidenceServer, out: string, wanted: (name: string) => boolean = () => true): Promise<{ failures: string[]; result: Record<string, unknown>[]; frames: FrameRecord[] }> {
  const failures: string[] = [];
  const result: Record<string, unknown>[] = [];
  const frames: FrameRecord[] = [];
  const kinds = (text: string) => componentSpans(text).map((span) => (span.lang === "mermaid" ? "diagram" : span.lang));
  const looks = [[320, "light"], [390, "dark"], [768, "light"], [1440, "light"]] as const;
  await pool((["claude", "codex"] as Engine[]).flatMap((engine) => LANGS.flatMap((lang) => looks.map(([width, theme]) => ({ engine, lang, width, theme })))), async ({ engine, lang, width, theme }) => {
    const tag = `16-${width}-${theme}-${lang}-${engine}`;
    if (!wanted(tag)) return;
    const text = REAL_TEXT[engine][lang];
    const expected = kinds(text);
    const { context, page, pageErrors } = await open(browser, server, `view=stream&engine=${engine}`, width, theme, lang);
    try {
      let early = 0;
      let openSeen = 0;
      let midFrame = false;
      for (let at = 0; at < text.length; at += 48) {
        const prefix = text.slice(0, at + 48);
        await page.evaluate((piece) => (window as unknown as Llv).llvVisual.delta(piece), text.slice(at, at + 48));
        const now = await census(page);
        /* A fence that closed on the last line, newline not yet arrived, counts as closed: the stream draws it provisionally. */
        const closed = kinds(prefix).length;
        if (now.drawn.length + now.loading > closed) early++;
        if (now.open) openSeen++;
        if (now.failed.length) failures.push(`${tag}: a block shown as its source while streaming at ${prefix.length} characters: ${now.failed.join(", ")}`);
        if (!midFrame && now.open && now.drawn.length >= 1) {
          midFrame = true;
          await page.evaluate(() => {
            const box = document.querySelector("[data-feed-component-open]")!;
            box.scrollIntoView({ block: "center" });
          });
          const file = `${PREFIX}16-${width}-${theme}-${lang}-${engine}-streaming.png`;
          await page.screenshot({ path: path.join(out, file) });
          frames.push({ file, variant: 16, name: "real turn", width, theme, lang, engine, note: `while streaming, ${prefix.length} of ${text.length} characters: ${now.drawn.length} drawn, a block still being written` });
        }
      }
      await page.waitForFunction((count) => document.querySelectorAll("[data-feed-component]").length >= count && !document.querySelector("[data-feed-component-reserved]"), expected.length, { timeout: 60_000 });
      const live = await census(page);
      await page.evaluate((full) => (window as unknown as Llv).llvVisual.settleStream(full), text);
      await page.waitForFunction((count) => document.querySelectorAll("[data-feed-component]").length >= count && !document.querySelector("[data-feed-component-reserved]") && !document.querySelector("[data-live-turn]"), expected.length, { timeout: 60_000 });
      const reloaded = await census(page);
      const record = { engine, lang, width, theme, characters: text.length, expected, live: live.drawn, reloaded: reloaded.drawn, piecesWithOpenBlock: openSeen, piecesDrawnEarly: early, failed: reloaded.failed };
      result.push(record);
      if (early) failures.push(`${tag}: ${early} pieces drew a component before its fence closed`);
      if (JSON.stringify(live.drawn) !== JSON.stringify(expected)) failures.push(`${tag}: live drew ${live.drawn.join(",")} for ${expected.join(",")}`);
      if (JSON.stringify(reloaded.drawn) !== JSON.stringify(expected)) failures.push(`${tag}: the reloaded row drew ${reloaded.drawn.join(",")} for ${expected.join(",")}`);
      if (reloaded.failed.length) failures.push(`${tag}: blocks shown as their source after the reload: ${reloaded.failed.join(", ")}`);
      if (!openSeen) failures.push(`${tag}: no piece showed a block being written`);
      await page.evaluate(() => document.querySelector("[data-feed-component]")!.scrollIntoView({ block: "start" }));
      await settled(page);
      const file = `${PREFIX}16-${width}-${theme}-${lang}-${engine}-reloaded.png`;
      await page.screenshot({ path: path.join(out, file) });
      frames.push({ file, variant: 16, name: "real turn", width, theme, lang, engine, note: `after the reload: ${reloaded.drawn.join(", ")}` });
      if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
    } catch (error) { failures.push(`${tag}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
  });
  return { failures, result, frames };
}

/* ---------- the place of the reader, and what is loaded when ---------- */

const words = (n: number, lang: Lang) => lang === "uk"
  ? `Крок ${n}: лінія стоїть на рев'ю, відкрито два зауваження, збирач працює над другим, від вас нічого не потрібно, а наступний крок почнеться, щойно перевірки закінчаться.`
  : `Step ${n}: the lane is in review, two findings are open, the builder is on the second one, nothing waits for you, and the next step starts as soon as the checks are done.`;
const paragraphs = (from: number, count: number, lang: Lang) => Array.from({ length: count }, (_, i) => words(from + i, lang)).join("\n\n");

/** Puts `llvWords(start)` in the page: the box of the first line of the newest answer text that begins with `start`. */
const findWords = (page: Page) => page.evaluate(() => {
  Object.assign(window, { llvWords: (start: string): DOMRect | null => {
    let found: DOMRect | null = null;
    for (const answer of document.querySelectorAll("[data-feed-kind=answer]")) {
      const walker = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node.textContent ?? "").indexOf(start);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + start.length);
        found = range.getBoundingClientRect();
      }
    }
    return found;
  } });
});

/** Follows a paragraph after every paint and answers how far it ever stood from where it was. */
async function watchWords(page: Page, start: string): Promise<() => Promise<number>> {
  await page.evaluate((start) => {
    const find = () => (window as unknown as { llvWords: (start: string) => DOMRect | null }).llvWords(start);
    const found = find();
    if (!found) throw new Error(`no paragraph begins with ${start}`);
    const feed = document.querySelector("[data-tail-lines-start]")!.getBoundingClientRect();
    const top = found.top;
    if (top < feed.top || top > feed.bottom) throw new Error("the paragraph is not on screen");
    const watch = { most: 0, on: true };
    /* What each frame paints: a box that changes size in every frame is measured after the feed's own
       observers have put their scroll right, and before the paint. */
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.cssText = "position:fixed;left:-9px;top:0;width:1px;height:1px";
    probe.setAttribute("data-diagram-frame", "");
    const tick = () => { probe.style.width = probe.style.width === "1px" ? "2px" : "1px"; };
    new ResizeObserver(() => {
      const now = find();
      const by = now ? Math.abs(now.top - top) : 1e6;
      watch.most = Math.max(watch.most, by);
      if (watch.on) requestAnimationFrame(tick);
    }).observe(probe);
    Object.assign(window, { llvWatch: watch });
  }, start);
  return () => page.evaluate(async () => {
    const watch = (window as unknown as { llvWatch: { most: number; on: boolean } }).llvWatch;
    await new Promise((resolve) => setTimeout(resolve, 400));
    watch.on = false;
    return Math.round(watch.most * 10) / 10;
  });
}

/** Puts the paragraph that begins with `start` at a place in the feed, as a reader's own scroll does. */
async function readAt(page: Page, start: string, share: number): Promise<void> {
  await page.evaluate(async ([start, share, FEED]) => {
    const feed = document.querySelector<HTMLElement>(FEED)!;
    const place = () => (window as unknown as { llvWords: (start: string) => DOMRect | null }).llvWords(start)!;
    for (let turn = 0; turn < 3; turn++) {
      feed.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      const bounds = feed.getBoundingClientRect();
      feed.scrollTop += place().top - bounds.top - bounds.height * share;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  }, [start, share, FEED] as [string, number, string]);
}

/**
 * A figure that comes late or grows, against the words a reader has before
 * them: a diagram drawn above them in their own answer and in an earlier one,
 * an answer with every kind of block streaming in below, and the tail's last
 * words under a diagram that is drawn while the feed follows.
 */
export async function measureReadersPlace(browser: Browser, server: VisualEvidenceServer): Promise<{ failures: string[]; result: Record<string, unknown>[] }> {
  const failures: string[] = [];
  const result: Record<string, unknown>[] = [];
  const cases = ["drawn above, same answer", "drawn above, earlier answer", "streams below", "tail", "grows above"] as const;
  await pool(WIDTHS.flatMap((width) => cases.map((name, at) => ({ width, name, lang: LANGS[at % 2]! }))), async ({ width, name, lang }) => {
    const tag = `${name} at ${width}`;
    /* An answer written under the text being read, and one whose row stands above it. */
    const streams = name === "streams below" || name === "grows above";
    const { context, page, pageErrors } = await open(browser, server, "view=bench&engine=claude", width, "light", lang);
    try {
      const L = (en: string, uk: string) => (lang === "uk" ? uk : en);
      const diagram = fence("mermaid", laneSchema(L));
      const ask = L("How is the work going?", "Як іде робота?");
      const earlier = Array.from({ length: 4 }, (_, i) => ({ ask, answer: paragraphs(i * 10 + 100, 8, lang) }));
      const own = `${paragraphs(1, 3, lang)}\n\n${diagram}\n\n${paragraphs(4, 9, lang)}`;
      const turns = name === "drawn above, earlier answer" ? [...earlier, { ask, answer: `${words(1, lang)}\n\n${diagram}` }, { ask, answer: paragraphs(4, 12, lang) }]
        : streams ? [...earlier, { ask, answer: paragraphs(4, 12, lang) }, { ask, answer: null }]
        : name === "tail" ? [...earlier, { ask, answer: `${words(1, lang)}\n\n${diagram}\n\n${words(4, lang)}` }]
        : [...earlier, { ask, answer: own }];
      await findWords(page);
      /* The host holds its queue from its first request on: one drawing before the case. */
      await drawAll(page, [`flowchart TD\n  first --> drawing`]);
      await holdDiagrams(page, true);
      await show(page, turns);
      await page.waitForFunction((count) => document.querySelectorAll("[data-feed-kind=answer]").length === count, turns.filter((turn) => turn.answer !== null).length);
      if (!streams) await page.locator("[data-feed-component=diagram]").waitFor();
      const read = words(4, lang).slice(0, 7);
      if (name !== "tail") await readAt(page, read, streams ? 0.3 : 0.12);
      else await toTail(page);
      /* The feed settles a gesture first. */
      await page.waitForTimeout(500);
      const queued = await page.locator('[data-diagram-state="queued"]').count();
      const done = await watchWords(page, read);
      let grew: number | null = null;
      if (streams) {
        await holdDiagrams(page, false);
        const text = REAL_TEXT.claude[lang];
        for (let at = 0; at < text.length; at += 160) {
          await page.evaluate(([piece, above]) => (window as unknown as Llv).llvVisual.delta(piece, undefined, above ? 1 : undefined), [text.slice(at, at + 160), name === "grows above"] as [string, boolean]);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        }
      } else {
        const height = () => page.evaluate(() => document.querySelector("[data-feed-component=diagram]")!.getBoundingClientRect().height);
        const before = await height();
        await holdDiagrams(page, false);
        await page.waitForFunction(() => document.querySelector('[data-diagram-state="drawn"] img'), undefined, { timeout: 60_000 });
        grew = Math.round(await height() - before);
        if (!queued) failures.push(`${tag}: the diagram was drawn before the reader came to the words`);
      }
      const moved = await done();
      result.push({ case: name, width, lang, figureGrewBy: grew, wordsMovedBy: moved });
      if (moved > 1) failures.push(`${tag}: the words being read moved by ${moved} px`);
      if (pageErrors.length) failures.push(`${tag}: page errors ${pageErrors.join(" | ")}`);
    } catch (error) { failures.push(`${tag}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); } finally { await context.close(); }
  });
  return { failures, result };
}

/** What a page fetches for figures: nothing for a long conversation without one, nothing of the diagram library for a chart or a diagram nobody has come to, and the library once one is near. */
export async function measureLoading(browser: Browser, server: VisualEvidenceServer): Promise<{ failures: string[]; result: Record<string, unknown> }> {
  const failures: string[] = [];
  const result: Record<string, unknown> = {};
  const { context, page, requests } = await open(browser, server, "view=bench&engine=claude", 390, "light", "en");
  try {
    const ask = "How is the work going?";
    const plain = Array.from({ length: 60 }, (_, i) => ({ ask, answer: paragraphs(i * 10 + 100, 4, "en") }));
    const library = () => {
      const files = requests.map((request) => new URL(request.url)).filter((url) => url.pathname.startsWith(DIAGRAM_FRAME_BASE)).map((url) => url.pathname.slice(DIAGRAM_FRAME_BASE.length));
      const sent = server.manifest.files.filter((file) => files.includes(file.name));
      return { files: sent.length, bytes: sent.reduce((sum, file) => sum + file.bytes, 0), gzip: sent.reduce((sum, file) => sum + file.gzip, 0) };
    };
    const step = async (name: string, turns: { ask: string; answer: string | null }[]) => {
      await show(page, turns);
      await page.waitForFunction((text) => [...document.querySelectorAll("[data-feed-kind=answer]")].at(-1)?.textContent?.includes(text), turns.at(-1)!.answer!.slice(0, 20));
      await settled(page);
      await Bun.sleep(600);
      result[name] = { ...library(), frames: await page.locator("iframe").count() };
    };
    const chart = examples("en", "claude")[0]!.answer;
    const diagram = `Here is the schema.\n\n${fence("mermaid", laneSchema(L_EN))}`;
    await step("sixty answers without a figure", plain);
    await step("a chart at the tail", [...plain, { ask, answer: chart }]);
    await step("a diagram far above the tail", [{ ask, answer: diagram }, ...plain]);
    for (const [name, read] of Object.entries(result)) if ((read as { files: number }).files) failures.push(`${name}: the diagram library was loaded`);
    await show(page, [...plain, { ask, answer: diagram }]);
    await page.waitForFunction(() => document.querySelector('[data-diagram-state="drawn"]'), undefined, { timeout: 60_000 });
    result["a diagram on screen"] = { ...library(), frames: await page.locator("iframe").count() };
    if (!library().files) failures.push("a drawn diagram fetched nothing, so the count above cannot fail");
  } finally { await context.close(); }
  return { failures, result };
}
