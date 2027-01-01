import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { alignFeedsToWholeLines, assertFrameLayout, assertTextWhole, buildCaptureEnvironment, captureTempRoot, SCRATCH_ROOT, SHOTS, cropSvg, freezeFrameClock, judgeRenderBack, openTarget, RENDER_BACK_TILE, RENDER_BACK_TILE_LIMIT, ringClipPath, type RingBox, snapCrop, waitForFrameText, withPointSize } from "./capture-readme-media";
import { seatTickPolicy } from "../src/lib/monitor/seatTick";
import { seedDemoHome } from "./readme-demo-state";

const box = (overrides: Partial<RingBox> = {}): RingBox => ({
  width: 200,
  height: 60,
  inset: { top: 2, right: 2, bottom: 2, left: 2 },
  radii: [[12, 12], [12, 12], [12, 12], [12, 12]],
  ...overrides,
});

test("a ring's clip is the border box less the content box, cut even-odd", () => {
  expect(ringClipPath(box())).toBe(
    'path(evenodd, "'
      + "M 12 0 H 188 A 12 12 0 0 1 200 12 V 48 A 12 12 0 0 1 188 60 H 12 A 12 12 0 0 1 0 48 V 12 A 12 12 0 0 1 12 0 Z "
      + "M 12 2 H 188 A 10 10 0 0 1 198 12 V 48 A 10 10 0 0 1 188 58 H 12 A 10 10 0 0 1 2 48 V 12 A 10 10 0 0 1 12 2 Z"
      + '")',
  );
});

test("the hole's corners lose the inset on each side and never go below zero", () => {
  const clip = ringClipPath(box({ inset: { top: 2, right: 2, bottom: 2, left: 14 }, radii: [[12, 12], [0, 0], [12, 12], [12, 12]] }));
  const hole = clip.slice(clip.indexOf("Z M") + 2);
  /* Left corners: 12 − 14 clamps the horizontal radius to 0, a square
     corner; the vertical one and the right corners lose 2. */
  expect(hole).toStartWith("M 14 2 H 198 A 0 0 0 0 1 198 2 V 48 A 10 10 0 0 1 188 58 H 14 A 0 10 0 0 1 14 48");
});

test("radii that overflow a side shrink by one factor, as CSS draws them", () => {
  const clip = ringClipPath(box({ width: 40, height: 20, inset: { top: 0, right: 0, bottom: 0, left: 0 }, radii: [[999, 999], [999, 999], [999, 999], [999, 999]] }));
  /* The short side (20) holds two radii, so each becomes 10. */
  expect(clip).toContain("M 10 0 H 30 A 10 10 0 0 1 40 10");
});

const frame = (width: number, height: number, paint?: (x: number, y: number) => number) => {
  const map = new Uint8Array(width * height);
  if (paint) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) map[y * width + x] = paint(x, y);
  return map;
};

test("identical frames pass", () => {
  const verdict = judgeRenderBack(frame(320, 256), 320, 256);
  expect(verdict).toEqual({ ok: true, worstTile: { x: 0, y: 0, mean: 0 }, changedTileShare: 0, meanDifference: 0 });
});

test("a filled box where a ring belongs fails on the tile it fills", () => {
  /* A 2 px ring around a 256×96 card, filled solid instead: the card's inside differs by 180. */
  const verdict = judgeRenderBack(frame(640, 320, (x, y) => (x >= 64 && x < 320 && y >= 96 && y < 192 ? 180 : 0)), 640, 320);
  expect(verdict.ok).toBe(false);
  expect(verdict.worstTile).toEqual({ x: 64, y: 96, mean: 180 });
});

test("one mis-painted chip the size of a tile fails in an otherwise identical frame", () => {
  const verdict = judgeRenderBack(frame(2560, 1600, (x, y) => (x >= 640 && x < 640 + RENDER_BACK_TILE && y >= 320 && y < 320 + RENDER_BACK_TILE ? 120 : 0)), 2560, 1600);
  expect(verdict.ok).toBe(false);
  expect(verdict.changedTileShare).toBeLessThan(0.001);
  expect(verdict.worstTile.mean).toBeGreaterThan(RENDER_BACK_TILE_LIMIT);
});

test("antialiasing-sized differences on glyph edges pass", () => {
  /* One pixel in sixteen off by 60, as glyph edges drawn as paths and as
     text are: the six committed frames' worst tiles measured 3 to 7. */
  const verdict = judgeRenderBack(frame(640, 320, (x, y) => ((x + 3 * y) % 16 === 0 ? 60 : 0)), 640, 320);
  expect(verdict.ok).toBe(true);
  expect(verdict.worstTile.mean).toBeLessThan(RENDER_BACK_TILE_LIMIT);
});

test("a shift across the whole frame fails even when every tile stays under the limit", () => {
  const verdict = judgeRenderBack(frame(640, 320, () => 12), 640, 320);
  expect(verdict.ok).toBe(false);
  expect(verdict.worstTile.mean).toBe(12);
  expect(verdict.changedTileShare).toBe(1);
});

test("a map of the wrong size is refused", () => {
  expect(() => judgeRenderBack(new Uint8Array(10), 4, 4)).toThrow("expected 16");
});

test("a unitless page size from a newer cairo is written back in points", () => {
  const head = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600" viewBox="0 0 960 600">';
  expect(withPointSize(`${head}<filter width="100%" height="100%"/></svg>`))
    .toBe('<svg xmlns="http://www.w3.org/2000/svg" width="960pt" height="600pt" viewBox="0 0 960 600"><filter width="100%" height="100%"/></svg>');
});

test("a page size already in points is left alone", () => {
  const svg = '<svg width="294pt" height="636pt" viewBox="0 0 294 636"></svg>';
  expect(withPointSize(svg)).toBe(svg);
});

test("a crop shrinks inward to whole pixels and stays on the screen", () => {
  expect(snapCrop({ x: 255, y: 355.75, width: 400, height: 478.25 }, { width: 1440, height: 896 })).toEqual({ x: 255, y: 356, width: 400, height: 478 });
  expect(snapCrop({ x: 12.4, y: 11.6, width: 400.2, height: 300 }, { width: 1440, height: 896 })).toEqual({ x: 13, y: 12, width: 399, height: 299 });
  expect(snapCrop({ x: -3, y: 880, width: 100, height: 40 }, { width: 1440, height: 896 })).toEqual({ x: 0, y: 880, width: 97, height: 16 });
  expect(() => snapCrop({ x: 1500, y: 0, width: 10, height: 10 }, { width: 1440, height: 896 })).toThrow();
});

test("a cropped frame's root names the crop in points and keeps everything else", () => {
  const svg = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="1080pt" height="672pt" viewBox="0 0 1080 672">\n<rect width="10" height="10"/></svg>';
  const cropped = cropSvg(svg, { x: 12, y: 12, width: 1416, height: 872 });
  expect(cropped).toContain('width="1062pt" height="654pt" viewBox="9 9 1062 654"');
  expect(cropped).toContain('<rect width="10" height="10"/>');
  expect(() => cropSvg("<svg></svg>", { x: 0, y: 0, width: 1, height: 1 })).toThrow();
});

test("the capture carries the workflow's CPU placement opt-out into the Viewer", () => {
  const env = buildCaptureEnvironment("/capture-root", { NODE_ENV: "production", DELEGATUS_AGENT_CPU: "off" });
  expect(env.DELEGATUS_AGENT_CPU).toBe("off");
});

test("the capture runs without the seat-tick monitor, and both board frames refuse its alarm card", () => {
  /* The monitor files «Orchestrator seat cannot use its Viewer MCP» in Inbox
     for the demo seat, whose conversation the agent registry does not hold. */
  expect(seatTickPolicy(buildCaptureEnvironment("/capture-root"))).toBeNull();
  for (const id of ["board", "phone-board"]) {
    const shot = SHOTS.find(candidate => candidate.id === id)!;
    expect(shot.absentText).toContain("Orchestrator seat cannot use its");
    expect(shot.absentText).toContain("Viewer MCP");
  }
});

test("the README orchestrator frame requires the Needs you tab and rejects the old Decisions label", () => {
  const shot = SHOTS.find(candidate => candidate.id === "orchestrator")!;
  expect(shot.requiredText).toContain("it waits in Needs you with two related questions");
  expect(shot.absentText).toContain("Decisions");
});

test("normal README captures ignore an ambient TMPDIR nested under HOME", () => {
  const previous = process.env.TMPDIR;
  const previousHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "readme-home-")).replaceAll("\\", "/");
  try {
    process.env.HOME = home;
    process.env.TMPDIR = path.join(home, "tmp");
    expect(captureTempRoot(false)).toBe(SCRATCH_ROOT);
    expect(captureTempRoot(true)).toBe(os.tmpdir());
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the complete README capture seed finishes in a fresh process and private state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "readme-seed-test-"));
  const env = buildCaptureEnvironment(root);
  for (const dir of [env.HOME!, env.TMPDIR!, env.XDG_CONFIG_HOME!, env.LLV_STATE_DIR!]) fs.mkdirSync(dir, { recursive: true });
  try {
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "capture-readme-media.ts"), "--seed-only"], {
      env: { ...env, LLV_STATE_OWNER: undefined }, encoding: "utf8", timeout: 30_000,
    });
    expect({ error: result.error?.message, status: result.status, stderr: result.status === 0 ? "" : result.stderr }).toEqual({ error: undefined, status: 0, stderr: "" });
    expect(result.stdout).toContain("README seed completed");
    // Reaching the last orchestrator write proves more than just importing the seed.
    const capture = fs.readdirSync(env.TMPDIR!).find(name => name.startsWith("llv-readme-") && name !== "llv-readme-latest")!;
    const state = path.join(env.TMPDIR!, capture, "home/.config/agent-log-viewer/state");
    expect(fs.existsSync(path.join(state, "state.sqlite"))).toBe(true);
    const { seats } = JSON.parse(fs.readFileSync(path.join(state, "orchestrator-seats.json"), "utf8"));
    const [seat] = Object.values(seats) as { conversationId: string; path: string }[];
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { resolveBackendIdentity: true });
    try {
      const entry = registry.conversationEntry({ conversationId: seat!.conversationId });
      expect(entry).toMatchObject({ kind: "ready", path: seat!.path });
      if (entry.kind !== "ready") throw new Error("Missing demo conversation");
      const writer = registry.hostEntry({ engine: "claude", sessionId: entry.nativeId });
      expect(writer?.artifactPath).toBe(seat!.path);
      expect(writer?.structuredHost?.process?.pid).toBe(result.pid);
    } finally { registry.close(); }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

async function withGeometryPage(check: (page: import("playwright-core").Page) => Promise<void>) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, ignoreDefaultArgs: ["--hide-scrollbars"], env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
    page.setDefaultTimeout(5_000);
    await check(page);
  } finally {
    await browser.close();
  }
}

// Each control owns its browser and deadline. Combining every refusal under
// one timeout made a slow CI browser exhaust it before reaching the last cases.
// CI supplies Chrome; the local publication hook still exercises the real seed.
describe.skipIf(!process.env.CHROME_BIN)("frame geometry", () => {
  const shot = { ...SHOTS[0]!, id: "control", viewport: { width: 320, height: 240 }, subjects: ["#subject"] };

  test("accepts a whole subject and refuses an empty subject list", () => withGeometryPage(async page => {
    await page.setContent('<div id="subject" style="position:absolute;left:10px;top:10px;width:100px;height:100px"></div>');
    expect(await assertFrameLayout(page, shot)).toHaveLength(1);
    await expect(assertFrameLayout(page, { ...shot, subjects: [] })).rejects.toThrow("no defining subjects");
  }), 60_000);

  test.each([
    ["left", -10, 10],
    ["right", 250, 10],
    ["top", 10, -10],
    ["bottom", 10, 200],
  ] as const)("refuses a subject clipped at the %s viewport edge", (_edge, left, top) => withGeometryPage(async page => {
    await page.setContent(`<div id="subject" style="position:absolute;left:${left}px;top:${top}px;width:100px;height:100px"></div>`);
    await expect(assertFrameLayout(page, shot)).rejects.toThrow("clipped");
  }), 60_000);

  test("refuses a subject clipped by an ancestor", () => withGeometryPage(async page => {
    await page.setContent('<div style="position:relative;width:50px;height:50px;overflow:hidden"><div id="subject" style="width:100px;height:100px"></div></div>');
    await expect(assertFrameLayout(page, shot)).rejects.toThrow("clipped");
  }), 60_000);

  test("refuses a subject clipped by the crop", () => withGeometryPage(async page => {
    await page.setContent('<div id="subject" style="width:100px;height:100px"></div>');
    await expect(assertFrameLayout(page, shot, { x: 0, y: 0, width: 50, height: 50 })).rejects.toThrow("clipped");
  }), 60_000);

  test("refuses a missing subject", () => withGeometryPage(async page => {
    await page.setContent('<div id="subject" style="width:100px;height:100px"></div>');
    await expect(assertFrameLayout(page, { ...shot, subjects: ["#missing"] })).rejects.toThrow("#missing");
  }), 60_000);
});

test.skipIf(!process.env.CHROME_BIN)("every capture target is present in the initial document URL before hash listeners mount", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "readme-target-test-"));
  const { chromium } = await import("playwright-core");
  let browser: import("playwright-core").Browser | undefined;
  try {
    const env = buildCaptureEnvironment(root);
    const layout = seedDemoHome(env.HOME!, env.LLV_STATE_DIR!, Date.parse("2026-10-19T12:00:00Z"));
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
    for (const target of [{ kind: "overview" } as const, ...SHOTS.map(shot => shot.target)]) {
      const page = await browser.newPage();
      // Read the target once, as hydration does, without a hashchange listener.
      await page.route("http://readme.invalid/**", route => route.fulfill({
        contentType: "text/html",
        body: '<body><script>document.body.append(location.hash || "overview")</script></body>',
      }));
      await openTarget(page, "http://readme.invalid", target, layout);
      const expected = target.kind === "project" ? `#p=${encodeURIComponent(layout.ids[target.project])}`
        : target.kind === "conversation" ? `#f=${encodeURIComponent(layout.files[target.key]!.path)}` : "overview";
      expect(await page.locator("body").innerText()).toBe(expected);
      await expect(openTarget(page, "http://readme.invalid", { kind: "conversation", key: "missing" }, layout)).rejects.toThrow("no transcript seeded for missing");
      await page.close();
    }
  } finally {
    await browser?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(!process.env.CHROME_BIN)("initial target readiness does not require unrelated network idle", async () => {
  const { chromium } = await import("playwright-core");
  let release: ((response: Response) => void) | undefined;
  let requestDeadline: ReturnType<typeof setTimeout> | undefined;
  let requestStarted!: () => void;
  const pendingRequest = new Promise<void>(resolve => { requestStarted = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/pending") {
        return new Promise<Response>(resolve => {
          release = resolve;
          requestStarted();
        });
      }
      return new Response('<body>Seeded row ready<script>if(location.hash.startsWith("#p=")) fetch("/pending")</script></body>', {
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  let browser: import("playwright-core").Browser | undefined;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(3_000);
    const layout = { ids: { "harbor-api": "fixture" }, files: {} } as unknown as Parameters<typeof openTarget>[3];
    await openTarget(page, `http://127.0.0.1:${server.port}`, { kind: "project", project: "harbor-api" }, layout);
    await Promise.race([
      pendingRequest,
      new Promise<never>((_, reject) => {
        requestDeadline = setTimeout(() => reject(new Error("background request did not start")), 3_000);
      }),
    ]);
    await waitForFrameText(page, { id: "board", requiredText: ["Seeded row ready"] }, 3_000);
    expect(release).toBeDefined();
    expect(new URL(page.url()).hash).toBe("#p=fixture");
  } finally {
    clearTimeout(requestDeadline);
    release?.(new Response("done"));
    server.stop(true);
    await browser?.close();
  }
}, 30_000);

test.skipIf(!process.env.CHROME_BIN)("board preparation waits for the orchestrator fold control to mount", async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    await page.setContent("<main></main>");
    let settled = false;
    const pending = SHOTS[0]!.prepare!(page).then(() => { settled = true; });
    await page.evaluate(() => document.querySelector("main")!.setAttribute("data-checked", "true"));
    expect(settled).toBe(false);
    await page.evaluate(() => {
      document.querySelector("main")!.innerHTML = '<section data-orchestrator-panel><button data-seat-collapse aria-expanded="true" aria-label="Collapse the orchestrator chat (O)">Fold</button></section>';
      const button = document.querySelector("button")!;
      button.onclick = () => {
        button.dataset.clicks = String(Number(button.dataset.clicks ?? 0) + 1);
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-label", "Expand the orchestrator chat (O)");
      };
    });
    await pending;
    await SHOTS[0]!.prepare!(page);
    expect(await page.locator("button").getAttribute("aria-expanded")).toBe("false");
    expect(await page.locator("button").getAttribute("data-clicks")).toBe("1");
  } finally {
    await browser.close();
  }
}, 60_000);

test.skipIf(!process.env.CHROME_BIN)("frame readiness waits for all required text together before the clock freezes", async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage();
    const moment = Date.parse("2026-10-19T12:00:00Z");
    await page.clock.install({ time: moment });
    await page.clock.pauseAt(moment + 1_000);
    await page.setContent("<main>First row</main>");
    const shot = { id: "board", requiredText: ["First row", "Last row"] };
    let settled = false;
    const pending = waitForFrameText(page, shot).then(() => { settled = true; });
    // A later render replaces the first row: both must exist in one frame.
    await page.evaluate(() => { document.querySelector("main")!.textContent = "Last row"; });
    await page.clock.runFor(32);
    expect(settled).toBe(false);
    await page.evaluate(() => { document.querySelector("main")!.append(" · First row"); });
    await page.clock.runFor(32);
    await pending;
    expect(settled).toBe(true);
    await freezeFrameClock(page);
    expect(await page.locator("main").innerText()).toBe("Last row · First row");
    // Already prepared frames and frames without required text need no delay.
    await waitForFrameText(page, shot);
    await waitForFrameText(page, { id: "empty", requiredText: [] });
  } finally {
    await browser.close();
  }
}, 60_000);

test.skipIf(!process.env.CHROME_BIN)("frame readiness refuses truly missing or hidden text at its deadline", async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage();
    await page.setContent('<main>First row<span hidden>Last row</span></main>');
    const shot = { id: "board", requiredText: ["First row", "Last row", "Another missing row"] };
    await expect(waitForFrameText(page, shot, 250)).rejects.toThrow('board: missing text "Last row"');
    await page.setContent("<main>First row · Last row</main>");
    await expect(waitForFrameText(page, shot, 250)).rejects.toThrow('board: missing text "Another missing row"');
    await page.close();
    await expect(waitForFrameText(page, shot, 250)).rejects.toThrow("closed");
  } finally {
    await browser.close();
  }
}, 60_000);

test.skipIf(!process.env.CHROME_BIN)("freezing a frame tolerates a browser delay longer than the pause lead", async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage();
    await page.clock.install({ time: Date.parse("2026-10-19T12:00:00Z") });
    const pauseAt = page.clock.pauseAt.bind(page.clock);
    page.clock.pauseAt = async (moment) => {
      // Advance the real clock implementation, without sleeping, between the
      // captured time and the pause arriving at the browser.
      await page.clock.fastForward(2_000);
      await pauseAt(moment);
    };
    const moment = await freezeFrameClock(page);
    expect(await page.evaluate(() => Date.now())).toBe(moment);
    await page.clock.runFor(2_000);
    expect(await page.evaluate(() => Date.now())).toBe(moment);
  } finally {
    await browser.close();
  }
}, 60_000);

/* A feed of 20 px lines, scrolled to its tail, whose top edge falls 8 px into a line. */
const CUT_FEED = `<div class="reader" style="font:14px/20px monospace">
  <div data-log-feed-scroller style="box-sizing:border-box;height:110px;overflow-y:auto;padding:0 0 2px">
    ${Array.from({ length: 12 }, (_, index) => `<div>line ${index + 1}</div>`).join("")}
  </div>
</div>`;

test.skipIf(!process.env.CHROME_BIN)("text check refuses a line cut by a feed edge, a clipping box or the frame, and the feed rests on a whole line", async () => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, ignoreDefaultArgs: ["--hide-scrollbars"], env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR } });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
    const shot = { id: "control", viewport: { width: 320, height: 240 } };
    await page.setContent(`<body style="margin:0">${CUT_FEED}</body>`);
    await page.locator("[data-log-feed-scroller]").evaluate((feed) => { feed.scrollTop = feed.scrollHeight; });
    await expect(assertTextWhole(page, shot)).rejects.toThrow("text cut");
    await alignFeedsToWholeLines(page, ".reader");
    await assertTextWhole(page, shot);
    const top = await page.locator("[data-log-feed-scroller]").evaluate((feed) => {
      const edge = feed.getBoundingClientRect().top;
      return Math.min(...[...feed.children].map((line) => {
        const range = document.createRange();
        range.selectNodeContents(line);
        return range.getBoundingClientRect().top - edge;
      }).filter((offset) => offset >= 0));
    });
    /* The first whole line starts at the edge, not a gap below it. */
    expect(top).toBeLessThan(1);

    /* A meta line that runs out of room and clips its last word. */
    await page.setContent('<body style="margin:0;font:14px sans-serif"><div style="width:120px;display:flex;overflow:hidden;white-space:nowrap"><span style="flex-shrink:0">done · 30m ago · Opus 5.5 · high</span></div></body>');
    await expect(assertTextWhole(page, shot)).rejects.toThrow("left/right");
    /* The same line shortened with an ellipsis is the product's own truncation. */
    await page.setContent('<body style="margin:0;font:14px sans-serif"><div style="width:120px;overflow:hidden"><span style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">done · 30m ago · Opus 5.5 · high</span></div></body>');
    await assertTextWhole(page, shot);
    /* A code line in a sideways scrolling block, and a line scrolled wholly out of view. */
    await page.setContent('<body style="margin:0;font:14px/20px monospace"><pre style="width:120px;overflow-x:auto;margin:0">const charge = await payments.refund(body.chargeId);</pre><div style="height:40px;overflow-y:auto"><div>first</div><div>second</div><div>third</div></div></body>');
    await page.locator("div").first().evaluate((feed) => { feed.scrollTop = 20; });
    await assertTextWhole(page, shot);

    /* The frame's own edge through a line, unless a window drawn over it hides the line. */
    await page.setContent('<body style="margin:0;font:14px/20px sans-serif"><div style="position:absolute;left:0;top:50px">harbor-api</div></body>');
    await expect(assertTextWhole(page, shot, { x: 20, y: 0, width: 200, height: 200 })).rejects.toThrow("the frame's edge");
    await expect(assertTextWhole(page, shot, { x: 0, y: 55, width: 200, height: 100 })).rejects.toThrow("the frame's edge");
    await assertTextWhole(page, shot, { x: 0, y: 0, width: 200, height: 200 });
    await page.setContent('<body style="margin:0;font:14px/20px sans-serif"><div style="position:absolute;left:0;top:50px">harbor-api</div><div style="position:absolute;left:20px;top:0;width:200px;height:200px;background:#111"></div></body>');
    await assertTextWhole(page, shot, { x: 20, y: 0, width: 200, height: 200 });
  } finally {
    await browser.close();
  }
}, 60_000);
