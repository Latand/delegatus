/* #2761: eight real browser views of the board over retained registry history,
   while two writers run. One implementation with two callers: the candidate
   gate runs it inside a container from the candidate image against that
   image's own production build, and the board driver's `registry-history`
   case (scripts/capture-board-geometry.ts) runs it against a local build for
   rendered evidence. `candidateBrowser.ts` holds the bounds and the verdict.

   A request's time runs from the page issuing it to its last byte, so a wait
   for a free browser connection counts: the operator waits through it too.
   A request that failed counts the time until it did, and one still open
   after the window's bounded drain counts its age so far. An HTTP error
   left unread counts the wait to receive its status. Only the declared event
   streams (`CANDIDATE_BROWSER_STREAM_ROUTES`) stay open by design.
   Main-thread delay is bounded apart for the boot (navigation to a drawn
   board) and for operation after it. The server's own event loop is read
   from the probe preloaded into it, for the views opening (until their
   opening requests have settled) and for their operation after that. */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import type { CandidateBrowserMeasurements, CandidateBrowserServerLoop, CandidateBrowserView } from "./candidateBrowser";
import { CANDIDATE_BROWSER_STREAM_ROUTES, summarizeBrowserViews } from "./candidateBrowser";
import type { ServerLoopWindow } from "./candidateServerLoopProbe";

export const CANDIDATE_BROWSER_VIEWS = 8;
export const CANDIDATE_BROWSER_WINDOW_MS = 30_000;
/** Complete requests already in flight before judging the observation window. */
export const CANDIDATE_BROWSER_REQUEST_DRAIN_MS = 30_000;
/** How long after its last board drew the server is still answering the views'
    opening requests. A view issues two dozen of them, and the slowest arrive
    for seconds after the board is on screen: that tail belongs to the opening,
    which the server's loop is bounded for apart from its operation. */
export const CANDIDATE_BROWSER_SETTLE_MS = 5_000;

/** Where a browser can be found: an explicit path, else the image's own Chromium. */
export function candidateBrowserExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.LLV_CANDIDATE_BROWSER_BIN?.trim() || env.CHROME_BIN?.trim();
  if (explicit) return explicit;
  for (const candidate of ["/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** The probe of one server: how to start the server with it, and how to read it. */
export interface ServerLoopProbe {
  /** Interpreter arguments that load the probe, before the server's own. */
  preload: string[];
  env: Record<string, string>;
  /** The process the probe is watching, once it has started. */
  pid(): number | null;
  /** The server's event loop between two wall-clock instants; null when it did not answer. */
  read(from: number, to: number, recoveryTo?: number): Promise<ServerLoopWindow | null>;
  /** Hold the server's event loop once, for the gate's own refusal tests. */
  stall(ms: number): void;
}

/**
 * A probe for a server about to be started: `bun ...preload <server>` with
 * `env` loads `candidateServerLoopProbe.ts` into it. `prefix` names files in a
 * directory only the caller and that server use.
 */
export function serverLoopProbe(prefix: string): ServerLoopProbe {
  let asked = 0;
  return {
    preload: ["--preload", path.join(import.meta.dir, "candidateServerLoopProbe.ts")],
    env: { LLV_CANDIDATE_SERVER_LOOP: prefix },
    pid() {
      try { return Number(fs.readFileSync(`${prefix}.pid`, "utf8")) || null; } catch { return null; }
    },
    async read(from, to, recoveryTo) {
      const id = `window-${asked += 1}`;
      fs.writeFileSync(`${prefix}.ask.tmp`, JSON.stringify({ id, from, to, recoveryTo }));
      fs.renameSync(`${prefix}.ask.tmp`, `${prefix}.ask`);
      /* The probe looks every 100 ms of its own loop; a server held longer answers late. */
      for (const until = performance.now() + 15_000; performance.now() < until; await Bun.sleep(50)) {
        try {
          const answer = JSON.parse(fs.readFileSync(`${prefix}.${id}.json`, "utf8")) as ServerLoopWindow;
          fs.rmSync(`${prefix}.${id}.json`, { force: true });
          return answer;
        } catch { /* not answered yet */ }
      }
      fs.rmSync(`${prefix}.ask`, { force: true });
      return null;
    },
    stall(ms) {
      fs.writeFileSync(`${prefix}.stall.tmp`, String(ms));
      fs.renameSync(`${prefix}.stall.tmp`, `${prefix}.stall`);
    },
  };
}

export interface BrowserViewPin { path: string; conversationId: string; title: string }

/** The pin each view opens: a different transcribed conversation per view. */
export function browserViewPins(conversations: ReadonlyArray<{ path: string; conversationId: string }>, views = CANDIDATE_BROWSER_VIEWS): BrowserViewPin[] {
  return Array.from({ length: views }, (_, index) => {
    const selected = conversations[(index * 7 + 3) % conversations.length]!;
    /* The page names the conversation it opened by its title. */
    return { path: selected.path, conversationId: selected.conversationId, title: `Synthetic conversation ${Number(/(\d+)\.jsonl$/.exec(selected.path)?.[1] ?? -1)}` };
  });
}

export interface BrowserWriters {
  /** The runtime and the runner file that has the `--writer` mode. */
  runtime: string;
  entry: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  registry: string;
  keys: ReadonlyArray<{ key: string; servers: string[] }>;
  stopFile: string;
}

/** Chromium's own ends of a request that say nothing about the server. */
const BROWSER_NOT_A_FAILURE: ReadonlySet<string> = new Set(["net::ERR_ABORTED", "net::ERR_NETWORK_CHANGED"]);

/** A body can fail after the server has already sent an HTTP status. */
interface Request { route: string; files: boolean; status: number; ms: number; queuedMs: number; firstByteMs: number; at: number; error?: string }

/** What the board driver keeps beside each view's reading. */
export interface BrowserViewDiagnostics {
  view: number;
  hash: string;
  inputs: Array<{ atUtcMs: number; wheelMs: number; totalMs: number }>;
  nonSuccess: Array<{ route: string; status: number; count: number }>;
  slowest: Request[];
  opening: Request[];
  unfinished: Array<{ route: string; at: number; ageMs: number }>;
  failures: Array<{ route: string; error: string }>;
  /** The document's own timing from navigation: what the page waited for before any API request. */
  document: { responseStartMs: number; responseEndMs: number; domContentLoadedMs: number; loadMs: number } | null;
  /** The page's scripts and styles: how many, when the last one arrived, and the slowest. */
  assets: {
    count: number; bytes: number; lastEndMs: number;
    /** From the request's start: sent once a connection was free, first byte, last byte. */
    slowest: Array<{ name: string; startMs: number; ms: number; sentMs: number; firstByteMs: number; endMs: number }>;
  };
}

export interface BrowserRunResult {
  /** The actual operating interval, ending before request drain or cleanup. */
  operatingWindow: { fromUtcMs: number; toUtcMs: number; durationMs: number };
  views: CandidateBrowserView[];
  diagnostics: BrowserViewDiagnostics[];
  /** The server's event-loop delays of 100 ms or more, with the wall clock each ended at. */
  serverStalls: Array<{ at: number; ms: number }>;
  measurements: CandidateBrowserMeasurements;
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!) : 0;
}

function startWriters(writers: BrowserWriters, owner: number): { stop(): Promise<{ latencies: number[]; failures: number }> } {
  const children: ChildProcess[] = [];
  const results = [0, 1].map((half) => {
    const writer = spawn(writers.runtime, [writers.entry, "--writer", "--owner", String(owner),
      "--registry", writers.registry,
      "--keys", JSON.stringify(writers.keys.filter((_, index) => index % 2 === half)),
      "--stop", writers.stopFile], { cwd: writers.cwd, env: writers.env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(writer);
    return new Promise<{ latencies: number[]; failures: number }>((resolve) => {
      let output = "";
      let errors = "";
      writer.stdout?.on("data", (chunk) => { output += String(chunk); });
      writer.stderr?.on("data", (chunk) => { errors = `${errors}${String(chunk)}`.slice(-2_000); });
      writer.once("exit", (code) => {
        try {
          const report = JSON.parse(output.trim().split("\n").at(-1) ?? "{}") as { latencies?: number[]; failures?: number; busy?: number };
          resolve({ latencies: report.latencies ?? [], failures: (report.failures ?? 0) + (report.busy ?? 0) });
        } catch {
          /* A writer that could not even report is a failed writer, never zero failures. */
          if (errors) console.error(`[candidate browser] writer ${half} exited ${code}: ${errors.split("\n").filter(Boolean).slice(-3).join(" | ")}`);
          resolve({ latencies: [], failures: 1 });
        }
      });
    });
  });
  return {
    async stop() {
      fs.writeFileSync(writers.stopFile, "1");
      const timer = setTimeout(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); }, 15_000);
      const settled = await Promise.all(results);
      clearTimeout(timer);
      return { latencies: settled.flatMap((result) => result.latencies), failures: settled.reduce((sum, result) => sum + result.failures, 0) };
    },
  };
}

/**
 * Open {@link CANDIDATE_BROWSER_VIEWS} views of the board at `baseUrl`, each
 * pinning its own conversation, start the two writers once every view has
 * drawn, and watch each view hold its selection and answer input for the
 * window. The server must already be up and have built its first board.
 */
export async function measureBoardInBrowser(options: {
  baseUrl: string;
  executablePath: string | null;
  pins: readonly BrowserViewPin[];
  writers: BrowserWriters;
  /** The probe of the server at `baseUrl`. Without its reading the run is refused. */
  server: Pick<ServerLoopProbe, "read"> | null;
  /** Called once the views' opening has settled, with the window still to run. */
  onOperating?: (remainingMs: number) => void;
  windowMs?: number;
  screenshotDir?: string;
}): Promise<BrowserRunResult> {
  const { chromium } = await import("playwright-core");
  const windowMs = options.windowMs ?? CANDIDATE_BROWSER_WINDOW_MS;
  // Chromium's singleton socket must fit AF_UNIX even under a long stage root.
  // The descriptor aliases this owned directory without creating another root.
  const chromeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-chrome-"));
  const chromeFd = process.platform === "linux" ? fs.openSync(chromeTmp, "r") : null;
  const cleanChromeTmp = () => {
    if (chromeFd !== null) fs.closeSync(chromeFd);
    fs.rmSync(chromeTmp, { recursive: true, force: true });
  };
  const browser = await chromium.launch({
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    env: { ...process.env, TMPDIR: chromeFd === null ? chromeTmp : `/proc/${process.pid}/fd/${chromeFd}` },
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
  }).catch(error => { cleanChromeTmp(); throw error; });
  let writers: ReturnType<typeof startWriters> | null = null;
  let operating: ReturnType<typeof setTimeout> | undefined;
  try {
    const openedAt = Date.now();
    const views = await Promise.all(options.pins.map(async (pin, index) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      /* An operator's browser streams, so EventSource stays as it is. */
      await context.addInitScript(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("llv_lang", "en");
        localStorage.setItem("llvSound", "0");
        localStorage.setItem("llvSchemeMode", "select");
      });
      /* The page's own clock from the first script: a 50 ms timer that runs
         late by however long the main thread was busy, each sample stamped. */
      await context.addInitScript(() => {
        const probe = { lags: [] as Array<[number, number]> };
        (window as unknown as { __historyProbe: typeof probe }).__historyProbe = probe;
        let expected = performance.now() + 50;
        const tick = () => { const now = performance.now(); probe.lags.push([now, Math.max(0, now - expected)]); expected = now + 50; setTimeout(tick, 50); };
        setTimeout(tick, 50);
      });
      const page = await context.newPage();
      const requests: Request[] = [];
      let navigatedAt = 0;
      /* Ordinary requests the page started and has not finished: what can
         hold a connection, and what an operator is still waiting for. */
      const open = new Map<object, { route: string; at: number; startedAt: number; refusal?: Request }>();
      const tracking = { accepting: true };
      const ordinary = (url: URL) => url.pathname.startsWith("/api/") && !CANDIDATE_BROWSER_STREAM_ROUTES.has(url.pathname);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (tracking.accepting && ordinary(url)) open.set(request, { route: url.pathname, at: Date.now() - navigatedAt, startedAt: Date.now() });
      });
      // Chromium may never emit requestfinished for an unread refusal. Keep
      // only HTTP errors as a fallback. Other responses still have to finish.
      page.on("response", (response) => {
        if (response.status() < 400) return;
        const request = response.request();
        const started = open.get(request);
        if (!started) return;
        const timing = request.timing();
        started.refusal = {
          route: started.route, files: started.route === "/api/files", status: response.status(),
          at: started.at, ms: Date.now() - started.startedAt, error: `HTTP ${response.status()}`,
          queuedMs: Math.round(Math.max(0, timing.requestStart)),
          firstByteMs: Math.round(Math.max(0, timing.responseStart)),
        };
      });
      page.on("requestfinished", async (request) => {
        const started = open.get(request);
        if (!started) return;
        const timing = request.timing();
        const response = await request.response().catch(() => null);
        if (!open.delete(request)) return;
        requests.push({
          route: started.route,
          files: started.route === "/api/files",
          status: response?.status() ?? started.refusal?.status ?? 0,
          ms: Math.round(Math.max(0, timing.responseEnd)),
          queuedMs: Math.round(Math.max(0, timing.requestStart)),
          firstByteMs: Math.round(Math.max(0, timing.responseStart)),
          at: Math.round(timing.startTime - navigatedAt),
        });
      });
      page.on("requestfailed", (request) => {
        const started = open.get(request);
        if (!started) return;
        open.delete(request);
        const error = request.failure()?.errorText ?? "failed";
        const ms = Date.now() - started.startedAt;
        const status = request.existingResponse()?.status() ?? started.refusal?.status ?? 0;
        requests.push({ route: started.route, files: started.route === "/api/files", status,
          ms, queuedMs: 0, firstByteMs: 0, at: started.at, error });
      });
      navigatedAt = Date.now();
      const started = performance.now();
      await page.goto(`${options.baseUrl}/#f=${encodeURIComponent(pin.path)}`, { waitUntil: "domcontentloaded" });
      const drawn = await page.waitForSelector("[data-kanban-board]", { timeout: 60_000 }).then(() => true, () => false);
      const readyMs = drawn ? Math.round(performance.now() - started) : Number.POSITIVE_INFINITY;
      const { drawnAt, timeOrigin } = await page.evaluate(() => ({ drawnAt: performance.now(), timeOrigin: performance.timeOrigin }));
      return { index, context, page, pin, requests, open, tracking, readyMs, drawnAt, timeOrigin, staleSeen: 0, lostSeen: 0, inputs: [] as BrowserViewDiagnostics["inputs"] };
    }));
    writers = startWriters(options.writers, process.pid);
    /* The server's operation is read from here on; its opening until here. */
    const settleMs = Math.min(CANDIDATE_BROWSER_SETTLE_MS, windowMs / 3);
    let operatingAt = 0, operatingMono = 0;
    operating = setTimeout(() => {
      operatingAt = Date.now(); operatingMono = performance.now();
      options.onOperating?.(windowMs - settleMs);
    }, settleMs);
    const input = async (view: (typeof views)[number]) => {
      const atUtcMs = Date.now();
      const inputStarted = performance.now();
      await view.page.mouse.wheel(0, 240);
      const wheelMs = Math.round(performance.now() - inputStarted);
      await view.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
      view.inputs.push({ atUtcMs, wheelMs, totalMs: Math.round(performance.now() - inputStarted) });
    };
    /* The page opens the pin and then names it canonically, `#c=<id>`. */
    const holdsSelection = async (view: (typeof views)[number]) => {
      const hash = await view.page.evaluate(() => decodeURIComponent(location.hash));
      const named = hash.includes(`c=${view.pin.conversationId}`) || hash.includes(`f=${view.pin.path}`);
      return named && await view.page.getByText(view.pin.title, { exact: true }).count() > 0;
    };
    /* While the writers run: each view keeps its selection, never falls back
       to the missing-conversation notice, and answers an input. */
    for (const until = performance.now() + windowMs; performance.now() < until;) {
      await Promise.all(views.map(async (view) => {
        if (await view.page.locator("[data-stale-focus-notice]").count()) view.staleSeen += 1;
        if (!await holdsSelection(view)) view.lostSeen += 1;
      }));
      if (views[0]!.inputs.length < 2 && performance.now() > until - windowMs * (views[0]!.inputs.length ? 0.33 : 0.66)) {
        await Promise.all(views.map(input));
      }
      await Bun.sleep(2_000);
    }
    const operatingWindow = { fromUtcMs: operatingAt, toUtcMs: Date.now(),
      durationMs: operatingMono ? Math.floor(performance.now() - operatingMono) : 0 };
    // Freeze the measured request set before draining it. Polls started after
    // the observation window cannot keep this drain alive or enter its result.
    for (const view of views) view.tracking.accepting = false;
    const drainDeadline = performance.now() + CANDIDATE_BROWSER_REQUEST_DRAIN_MS;
    const written = await writers.stop();
    writers = null;
    /* The server's own account of the two spans, asked once the load is over. */
    const closedLoopAt = Date.now();
    while (views.some(view => [...view.open.values()].some(request => !request.refusal)) && performance.now() < drainDeadline) {
      await Bun.sleep(25);
    }
    const opened = await options.server?.read(openedAt, operatingAt) ?? null;
    const operated = await options.server?.read(operatingAt, closedLoopAt) ?? null;
    const server: CandidateBrowserServerLoop | null = opened && operated
      ? { samples: operated.samples, bootMaxMs: opened.maxMs, p95Ms: operated.p95Ms, maxMs: operated.maxMs } : null;
    const readings: CandidateBrowserView[] = [];
    const diagnostics: BrowserViewDiagnostics[] = [];
    for (const view of views) {
      const lags = await view.page.evaluate(() => (window as unknown as { __historyProbe: { lags: Array<[number, number]> } }).__historyProbe.lags);
      const bootLags = lags.filter(([at]) => at <= view.drawnAt).map(([, lag]) => lag);
      const operatingLags = lags.filter(([at]) => at > view.drawnAt && view.timeOrigin + at <= closedLoopAt).map(([, lag]) => lag);
      const hash = await view.page.evaluate(() => decodeURIComponent(location.hash));
      const documentTiming = await view.page.evaluate(() => {
        const entry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        return entry ? {
          responseStartMs: Math.round(entry.responseStart), responseEndMs: Math.round(entry.responseEnd),
          domContentLoadedMs: Math.round(entry.domContentLoadedEventEnd), loadMs: Math.round(entry.loadEventEnd),
        } : null;
      });
      const assets = await view.page.evaluate(() => {
        const entries = (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
          .filter((entry) => entry.name.includes("/_next/static/"));
        return {
          count: entries.length,
          bytes: entries.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
          lastEndMs: Math.round(Math.max(0, ...entries.map((entry) => entry.responseEnd))),
          slowest: [...entries].sort((left, right) => right.duration - left.duration).slice(0, 4)
            .map((entry) => ({
              name: new URL(entry.name).pathname.split("/").at(-1) ?? "", startMs: Math.round(entry.startTime), ms: Math.round(entry.duration),
              sentMs: Math.round(entry.requestStart - entry.startTime), firstByteMs: Math.round(entry.responseStart - entry.startTime),
              endMs: Math.round(entry.responseEnd - entry.startTime),
            })),
        };
      });
      const stillSelected = await holdsSelection(view);
      if (await view.page.locator("[data-stale-focus-notice]").count()) view.staleSeen += 1;
      const cards = await view.page.locator("[data-kanban-card]").count();
      // Settle each remaining refusal once, even if a late event follows
      // the drain. Headers alone cannot supply a successful file reading.
      for (const [request, started] of view.open) {
        if (!started.refusal) continue;
        view.requests.push(started.refusal);
        view.open.delete(request);
      }
      const answered = view.requests.filter(request => request.files && !request.error && request.status >= 200 && request.status < 400);
      const statuses = new Map<string, BrowserViewDiagnostics["nonSuccess"][number]>();
      for (const { route, status } of view.requests) {
        if (!status || (status >= 200 && status < 300)) continue;
        const key = `${route} ${status}`;
        const group = statuses.get(key) ?? { route, status, count: 0 };
        group.count++;
        statuses.set(key, group);
      }
      /* Boundary requests still open after the drain retain their elapsed age. */
      const closedAt = Date.now();
      const unfinished = [...view.open.values()].map((request) => ({ route: request.route, at: request.at, ageMs: closedAt - request.startedAt }));
      const timed = [...view.requests.map((request) => ({ route: request.route, ms: request.ms })),
        ...unfinished.map((request) => ({ route: `${request.route} (unanswered)`, ms: request.ageMs }))];
      const slowestTimed = [...timed].sort((a, b) => b.ms - a.ms)[0];
      const slowest = [...view.requests].sort((a, b) => b.ms - a.ms);
      /* A poll the page itself abandons for a newer one is the client's
         choice, and a request Chromium drops because the machine's network
         interfaces changed is the host's; the time of either is still
         counted above. Chromium also reports a bodyless 304 as aborted.
         Neither exception excuses an HTTP error received before the abort.
         Completed requests retain the existing 5xx rule. */
      const failures = view.requests.filter(request => request.error !== undefined
        ? request.status >= 400 || !BROWSER_NOT_A_FAILURE.has(request.error)
        : !request.status || request.status >= 500);
      const failureReason = (request: Request) => request.status >= 400 ? `HTTP ${request.status}` : request.error ?? "failed";
      const errors = failures.filter(request => request.files).length;
      const otherErrors = failures.filter(request => !request.files);
      readings.push({
        view: view.index,
        readyMs: view.readyMs,
        cards,
        selection: { stillSelected, checksLost: view.lostSeen, staleNoticeSeen: view.staleSeen },
        files: {
          answered: answered.length,
          answeredDuringWrites: answered.filter((request) => request.at > view.drawnAt).length,
          errors,
          p95Ms: percentile(answered.map((request) => request.ms), 0.95),
          maxMs: Math.max(0, ...answered.map((request) => request.ms)),
          queuedMaxMs: Math.max(0, ...view.requests.filter((request) => request.files).map((request) => request.queuedMs)),
        },
        api: {
          requests: view.requests.length + unfinished.length,
          maxMs: Math.round(Math.max(0, ...timed.map((request) => request.ms))),
          slowestRoute: slowestTimed?.route ?? null,
          errors: otherErrors.length,
          firstError: otherErrors[0] ? `${otherErrors[0].route} ${failureReason(otherErrors[0])}` : null,
          unfinished: unfinished.length,
        },
        lag: {
          bootMaxMs: Math.round(Math.max(0, ...bootLags)),
          samples: operatingLags.length, p95Ms: percentile(operatingLags, 0.95), maxMs: Math.round(Math.max(0, ...operatingLags)),
        },
        inputMs: view.inputs.map(input => input.totalMs),
      });
      diagnostics.push({
        view: view.index,
        hash: hash.replace(view.pin.conversationId, "<selected>").replace(view.pin.path, "<selected>"),
        inputs: view.inputs,
        nonSuccess: [...statuses.values()],
        slowest: slowest.slice(0, 5),
        opening: [...view.requests].sort((a, b) => a.at - b.at).slice(0, 60),
        unfinished: [...unfinished].sort((a, b) => a.at - b.at).slice(0, 10),
        /* A failed request, and an answer the server refused, with its status. */
        failures: failures.slice(0, 5).map(request => ({ route: request.route, error: failureReason(request) })),
        document: documentTiming,
        assets,
      });
      if (options.screenshotDir) await view.page.screenshot({ path: path.join(options.screenshotDir, `registry-history-view-${view.index}.png`) });
      await view.context.close();
    }
    const writes = {
      count: written.latencies.length,
      p95Ms: percentile(written.latencies, 0.95),
      maxMs: Math.round(Math.max(0, ...written.latencies)),
      failures: written.failures,
    };
    return { operatingWindow, views: readings, diagnostics, serverStalls: [...opened?.stalls ?? [], ...operated?.stalls ?? []], measurements: summarizeBrowserViews(readings, writes, server) };
  } finally {
    clearTimeout(operating);
    if (writers) await writers.stop().catch(() => undefined);
    try { await browser.close().catch(() => undefined); } finally { cleanChromeTmp(); }
  }
}

/** Opens a project whose orchestrator was last written long ago and waits for its
    message on screen. By default the page's own board requests are held back
    until then, so a chat that appears did not get there through a board.
    `--concurrent-board` lets them run beside it, as they do in use. */
export async function measureSeatInBrowser(baseUrl: string, project: string, message: string, prefix: string, phone: boolean) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: candidateBrowserExecutable() ?? undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 950 },
      hasTouch: phone, isMobile: phone, reducedMotion: "reduce" });
    await page.addInitScript(key => {
      localStorage.setItem("llv_lang", "en");
      localStorage.setItem("llvSound", "0");
      localStorage.setItem("llvProject", key);
    }, project);
    const starts: { route: string; pinned: boolean; at: number }[] = [];
    const traffic: { route: string; status: number; bytes: number; wire: number; ms: number }[] = [];
    const readings: Promise<void>[] = [];
    let release!: () => void;
    const latch = new Promise<void>(resolve => { release = resolve; });
    const concurrent = process.argv.includes("--concurrent-board");
    if (!concurrent) await page.route(/\/api\/files(?:\?|$)/, async route => { await latch; await route.continue().catch(() => {}); });
    const counters = () => {
      const { askedBy, ...queue } = JSON.parse(fs.readFileSync(prefix + ".board", "utf8")) as Record<string, number> & { askedBy: Record<string, number> };
      return { queue, askedBy };
    };
    const before = counters();
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const label = (url: URL) => url.pathname + (url.searchParams.get("view") === "identity" ? "?view=identity" : "");
    page.on("request", req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith("/api/")) starts.push({ route: label(url), pinned: url.searchParams.has("path"), at: elapsed() });
    });
    page.on("requestfinished", req => {
      const url = new URL(req.url());
      if (!url.pathname.startsWith("/api/")) return;
      const ms = elapsed();
      readings.push((async () => {
        const response = await req.response();
        if (response) traffic.push({ route: label(url), status: response.status(), ms, bytes: (await response.body()).length,
          wire: (await req.sizes()).responseBodySize });
      })().catch(() => {}));
    });
    let outcome = "timeout";
    let tap: number | null = null;
    try {
      await page.goto(baseUrl + "/#p=" + project, { waitUntil: "commit", timeout: 10000 });
      const timeout = () => Math.max(1, 10000 - elapsed());
      if (phone) {
        const control = page.locator("[data-mobile2-seat-open]").first();
        await control.waitFor({ timeout: timeout() });
        tap = elapsed();
        await control.click({ timeout: timeout() });
        // The card opens the chat itself, or its sheet, whose button does.
        const text = page.getByText(message, { exact: false }).first();
        const open = page.locator("[data-orchestrator-confirm]").first();
        await text.or(open).first().waitFor({ timeout: timeout() });
        if (!await text.isVisible()) await open.click({ timeout: timeout() });
      }
      await page.getByText(message, { exact: false }).first().waitFor({ timeout: timeout() });
      outcome = "message";
    } catch (error) {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
    } finally { release(); }
    const ms = elapsed();
    const observed = starts.slice();
    const reading = Promise.all(readings);
    const after = counters();
    const since = (now: Record<string, number>, then: Record<string, number>) =>
      Object.fromEntries(Object.keys(now).map(key => [key, now[key]! - (then[key] ?? 0)]));
    const builds = { ...since(after.queue, before.queue), askedBy: since(after.askedBy, before.askedBy) };
    const state = await page.locator("[data-orchestrator-state], [data-mobile2-seat-card], [data-kanban-seat]").first()
      .evaluate(el => el.getAttribute("data-orchestrator-state") ?? el.getAttribute("data-mobile2-seat-state") ?? el.getAttribute("data-collapsed"), undefined, { timeout: 500 }).catch(() => null);
    await reading;
    const metadata = traffic.filter(r => r.ms <= ms && ["/api/orchestrator/seat/transcript", "/api/conversations/entry"].includes(r.route));
    return { client: phone ? "phone" : "desktop", outcome, state, ms, tapToMessage: tap === null ? null : ms - tap,
      boardRequests: observed.filter(r => r.route === "/api/files").length,
      pins: observed.filter(r => r.route === "/api/files" && r.pinned).length,
      builds, metadata, traffic: traffic.filter(r => r.ms <= ms), starts: observed };
  } finally { await browser.close(); }
}
