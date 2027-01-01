import { expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import path from "node:path";
import tailwind from "@tailwindcss/postcss";
import { chromium, webkit, type Locator, type Browser, type BrowserContext, type ConnectOptions, type Page } from "playwright-core";
import postcss from "postcss";
import sharp from "sharp";

import { translate } from "@/lib/i18n";
import { stateDir } from "@/lib/configDir";
import { frameRecorder } from "@/lib/pipelines/frameReceipts";
import type { Pipeline } from "@/lib/pipelines/types";
import { isOperatorOwnedDirectory } from "@/lib/stateOwnership";
import { taskIconNodes } from "@/lib/tasks/taskIconNodes";
import { stubVoiceDevices as stubVoiceDevicesForSettings } from "@/test-helpers/voiceDevicesStub";
import { envClass } from "../../../scripts/gate-runner/env-classes";
import { createGateSandbox } from "../../../scripts/local-gate";

/** Native transport evidence projected through the production composer in
 * both canonical browser drivers. Operation IDs are preserved from capture. */
export async function captureNativeReceiptFrames(browser: Browser, out: string, input: string, widths: number[]) {
  fs.mkdirSync(out, { recursive: true });
  const served = await serveEvidenceFixture(out, "src/components/conversation/conversationWindowEvidence.fixture.tsx", {}, { outsideData: true });
    type Observation = { phase: string; admission: string; entries: {
      text: string; images: unknown[]; receipt: import("@/components/runtime/runtimeModel").RuntimeReceipt;
    }[] };
    const evidence: Record<string, unknown> = {};
    try {
      for (const admission of ["native-seat-adjacent", "contained", "contained-seat", "native-ambiguous"]) {
        const observations = JSON.parse(fs.readFileSync(path.join(input, admission + ".json"), "utf8")) as Observation[];
        expect(observations).toHaveLength(2);
        for (const width of widths) for (const theme of ["light", "dark"] as const) for (const lang of ["en", "uk"] as const) {
          const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=lifecycle&lang=${lang}`,
            { width, height: 844 }, theme, lang, "no-preference", width === 390, 1,
            new Date(Math.max(...observations.flatMap(observation => observation.entries.map(entry => Date.parse(entry.receipt.at)))) + 1000));
          try {
            await page.waitForSelector('[data-evidence-case="lifecycle"]');
            for (const observation of observations) {
              await page.evaluate(entries => {
                (window as unknown as { llvHost: { nativeReceipts(rows: typeof entries): void } }).llvHost.nativeReceipts(entries);
              }, observation.entries);
              await page.waitForFunction(count => document.querySelectorAll("[data-outbox-entry]").length === count, observation.entries.length);
              const expected = observation.entries.map(entry => ({ id: entry.receipt.idempotencyKey,
                state: observation.phase === "completed" ? "delivered" : "delivering",
                wait: entry.receipt.status === "uncertain" ? "uncertain"
                  : entry.receipt.status === "queued" ? "awaiting-turn" : observation.phase === "completed" ? null : "handing-over" }));
              await page.waitForFunction(expected => expected.every(entry => {
                const row = Array.from(document.querySelectorAll("[data-outbox-entry]")).find(row => row.getAttribute("data-outbox-entry") === entry.id);
                return row?.getAttribute("data-outbox-state") === entry.state && row.getAttribute("data-outbox-wait") === entry.wait;
              }), expected).catch(async error => {
                const rows = await page.locator("[data-outbox-entry]").evaluateAll(elements => elements.map(element => ({
                  id: element.getAttribute("data-outbox-entry"), state: element.getAttribute("data-outbox-state"),
                  wait: element.getAttribute("data-outbox-wait"), text: element.textContent,
                })));
                fs.writeFileSync(path.join(out, "receipt-state-failure.json"), JSON.stringify({ admission, width, theme, lang, phase: observation.phase, expected, rows }, null, 2));
                throw error;
              });
              // Show the existing delivery disclosure so queued and unknown
              // outcomes are readable in the retained frame, including phone.
              for (const button of await page.locator('[data-outbox-progress]').all()) {
                if (await button.getAttribute("aria-expanded") === "false") await button.click();
              }
              if (observation.phase !== "completed") {
                await page.waitForFunction(count => document.querySelectorAll("[data-outbox-detail]").length === count, observation.entries.length);
              }
              const rows = await page.locator("[data-outbox-entry]").evaluateAll(elements => elements.map(element => ({
                id: element.getAttribute("data-outbox-entry"), state: element.getAttribute("data-outbox-state"),
                wait: element.getAttribute("data-outbox-wait"),
                text: element.textContent, buttons: element.querySelectorAll("button").length,
              })));
              expect(rows.map(row => row.id)).toEqual(observation.entries.map(entry => entry.receipt.idempotencyKey));
              for (const [i, row] of rows.entries()) {
                expect(row.text).toContain(observation.entries[i]!.text);
                if (observation.phase === "completed") expect(row.state).toBe("delivered");
                else expect(row.state).not.toBe("delivered");
              }
              if (admission === "contained" && observation.phase === "waiting") {
                expect(observation.entries[1]!.receipt.status).toBe("queued");
              }
              if (admission === "contained-seat" && observation.phase === "waiting") {
                expect(observation.entries.every(entry => entry.receipt.status === "queued")).toBe(true);
              }
              if (admission === "native-ambiguous" && observation.phase === "unconfirmed") {
                expect(observation.entries.every(entry => entry.receipt.status === "uncertain")).toBe(true);
                expect(await page.locator("[data-outbox-retry]").count()).toBe(0);
              }
              expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
              await page.evaluate(() => { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; } });
              const name = `${admission}-${observation.phase}-${width}-${theme}-${lang}`;
              evidence[name] = { original: observation, rows };
              await page.screenshot({ path: path.join(out, name + ".png"), fullPage: true });
              for (const button of await page.locator('[data-outbox-progress]').all()) {
                if (await button.getAttribute("aria-expanded") === "true") await button.click();
              }
            }
            expect(pageErrors).toEqual([]);
          } finally { await context.close(); }
        }
      }
      fs.writeFileSync(path.join(out, widths.join("-") + "-receipts.json"), JSON.stringify(evidence, null, 2));
    return Object.keys(evidence).length;
  } finally { served.stop(); }
}

/** Chrome's singleton socket must fit the platform's short Unix socket path. */
export async function withAppConnectBrowserTemp<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.TMPDIR, root = createGateSandbox();
  process.env.TMPDIR = root;
  try { return await run(); }
  finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The real form in the Decisions column and phone sheet, using the same
 * server form builder as publication. No GitHub navigation takes place.
 */
export async function captureAppConnectForms(browser: Browser, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  const server = await serveEvidenceFixture(path.join(out, "bundle-server"));
  const readings: unknown[] = [];
  try {
    for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const)
      for (const width of phone ? [390] : [1440, 1000]) for (const scenario of ["install", "private", "permissions"]) {
        const { context, page, pageErrors } = await openFixture(browser, `${server.base}?decisions=forge-connect-${scenario}`,
          { width, height: phone ? 844 : 700 }, theme, lang, "reduce", phone, 1, new Date("2030-01-01T00:00:00Z"));
        try {
          if (phone) { await page.locator("[data-mobile2-seat-open]").click(); await page.locator("[data-decision-strip]").click(); }
          else {
            const seat = page.locator("[data-kanban-seat]"); await seat.waitFor();
            for (let notice = 0; notice < 3 && await page.locator("[data-attention-toast-dismiss]").count(); notice++) await page.locator("[data-attention-toast-dismiss]").first().click();
            if (await seat.getAttribute("data-collapsed") === "1") await seat.locator("[data-seat-collapse]").click();
            if (!await page.locator("[data-orchestrator-panel] [data-decision-column]").isVisible()) await page.locator("[data-decision-strip]").click();
            await page.locator('[data-decision-tab="decisions"]').click();
          }
          const scope = phone ? '[data-mobile2-sheet="decisions"]' : '[data-decision-column="decisions"]';
          const card = page.locator(`${scope} [data-decision-card="open"]`).first();
          await card.waitFor();
          const links = card.locator("[data-prototype-link]");
          expect(await links.count()).toBe(scenario === "install" ? 1 : 2);
          const measurements: unknown[] = [];
          for (let index = 0; index < await links.count(); index++) {
            const link = links.nth(index);
            await link.scrollIntoViewIfNeeded();
            const reading = await link.evaluate(element => {
              const rect = element.getBoundingClientRect();
              let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
              for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
                if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left, box.left + parent.clientLeft); right = Math.min(right, box.left + parent.clientLeft + parent.clientWidth); }
                if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top, box.top + parent.clientTop); bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight); }
              }
              const range = document.createRange(); range.selectNodeContents(element);
              const text = [...range.getClientRects()].filter(r => r.width && r.height);
              return { height: rect.height, width: rect.width, href: (element as HTMLAnchorElement).href,
                whole: text.every(r => r.left >= left - 1 && r.right <= right + 1 && r.top >= top - 1 && r.bottom <= bottom + 1) };
            });
            expect(reading.whole).toBe(true); expect(reading.height).toBeGreaterThanOrEqual(44);
            expect(new URL(reading.href).hostname).toBe("github.com");
            measurements.push(reading);
          }
          await page.locator(scope).screenshot({ path: path.join(out, `${width}-${lang}-${theme}-${scenario}-open.png`) });
          await card.locator('[data-prototype-option="github-app-connect:0"]').click();
          const send = card.locator("[data-decision-send]"); await send.scrollIntoViewIfNeeded();
          expect(await send.isEnabled()).toBe(true);
          const confirmationWhole = await send.evaluate(element => {
            const rect = element.getBoundingClientRect();
            let top = 0, bottom = innerHeight;
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
              if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) {
                const box = parent.getBoundingClientRect();
                top = Math.max(top, box.top + parent.clientTop);
                bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight);
              }
            }
            return rect.top >= top - 1 && rect.bottom <= bottom + 1;
          });
          expect(confirmationWhole).toBe(true);
          await page.locator(scope).screenshot({ path: path.join(out, `${width}-${lang}-${theme}-${scenario}-ready.png`) });
          const reviewId = await card.getAttribute("data-decision-review");
          await send.click();
          if (phone) await page.locator('[data-mobile2-sheet="decisions"] [data-mobile2-close]').click();
          else if (width === 1000) await page.locator('[data-report-log-toggle="open"]').click();
          const record = page.locator(`[data-decision-card="answered"][data-decision-review="${reviewId}"]`);
          await record.waitFor();
          const retainedLinks = record.locator("[data-prototype-link]");
          expect(await retainedLinks.count()).toBe(scenario === "install" ? 1 : 2);
          await retainedLinks.first().scrollIntoViewIfNeeded();
          await record.screenshot({ path: path.join(out, `${width}-${lang}-${theme}-${scenario}-confirmed.png`) });
          expect(pageErrors).toEqual([]);
          readings.push({ width, lang, theme, scenario, measurements, confirmationEnabled: true, confirmationWhole, confirmedLinks: await retainedLinks.count() });
        } catch (error) {
          await page.screenshot({ path: path.join(out, `${width}-${lang}-${theme}-${scenario}-failure.png`) });
          throw error;
        } finally { await context.close(); }
      }
  } finally { server.stop(); }
  const file = path.join("evidence/forge-app-connect", phone ? "phone.json" : "desktop.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ driver: phone ? "src/components/mobile/issue1671Evidence.browser.test.tsx" : "src/components/kanban/kanbanBoard.browser.test.tsx", readings }, null, 2) + "\n");
  return readings;
}

/* The rendered-evidence harness shared by the browser drivers: a fixture
   module bundled for the browser and served with the production stylesheet on
   an ephemeral loopback port. `entry` defaults to the kanban board's fixture,
   so every #1695 caller is unchanged; another surface's driver passes its own.
   It also answers `/api/task-icons` the way the Viewer does (#2102), so a
   fixture draws lucide's real icons. */

/* One case of a browser driver, run so that its timeout fails that case and
   nothing after it. Bun's own per-test timeout abandons the body and kills the
   processes it spawned, so a wait still pending on the killed browser rejected
   later as "Unhandled error between tests" and a merge gate read the whole
   file as broken (2026-10-07). Here the case owns a deadline of its own, ahead
   of Bun's: when it passes, every browser and fixture server the case opened
   is closed, which settles its pending waits as failures of this case, and
   only then does the case fail. A body still running after its deadline cannot
   open another browser into the next case.

   The deadline is the declared timeout scaled for a loaded machine (load 25-35
   on 24 cores runs a case several times slower than an idle one) with a floor
   that covers bundling the fixture and starting Chromium. A hang costs the
   longer wait; a passing case is not slowed. LLV_BROWSER_TIMEOUT_SCALE
   overrides the factor. */
const BROWSER_TIMEOUT_SCALE = Number(process.env.LLV_BROWSER_TIMEOUT_SCALE) > 0 ? Number(process.env.LLV_BROWSER_TIMEOUT_SCALE) : 2;
const BROWSER_TIMEOUT_FLOOR = 90_000;
/* How long a timed-out body gets to unwind its own `finally` blocks once its
   browsers are gone, and how long each close may take. */
const SETTLE_MS = 15_000;

type CaseScope = { closers: (() => unknown)[]; expired: boolean };
const caseScope = new AsyncLocalStorage<CaseScope>();

function adopt(close: () => unknown) {
  caseScope.getStore()?.closers.push(close);
}

function openable(): CaseScope | undefined {
  const scope = caseScope.getStore();
  if (scope?.expired) throw new Error("this browser case has timed out; it cannot open another browser");
  return scope;
}

async function owned<T>(open: () => Promise<T>, close: (value: T) => unknown): Promise<T> {
  const scope = openable();
  const value = await open();
  scope?.closers.push(() => close(value));
  if (scope?.expired) {
    await close(value);
    throw new Error("this browser case timed out while its browser was starting");
  }
  return value;
}

async function closeAll(scope: CaseScope) {
  const closers = scope.closers.splice(0).reverse();
  await Promise.all(closers.map(async (close) => {
    await Promise.race([Promise.resolve().then(close).catch(() => undefined), Bun.sleep(SETTLE_MS)]);
  }));
}

/* A lane's frames go into a public pull request only with proof that a driver
   took them of its fixture (docs/design/pull-request-frames.md). The record is
   written for a page one of this process's own fixture servers served. A run
   that reads the operator's state, or a file its caller named, records none. */
const recorder = (() => {
  const evidence = process.env.LLV_EVIDENCE_DIR;
  const listed = evidence ? frameRecorder(process.cwd(), evidence, Bun.main) : null;
  if (!listed || isOperatorOwnedDirectory(stateDir())) return null;
  const callerFile = Object.keys(process.env).some((name) => process.env[name] && envClass(name) === "input-path" && !name.endsWith("_BINARY"));
  return callerFile ? null : listed;
})();
const recordedOrigins = new Map<string, (bytes: Uint8Array) => void>();
let recording = false;

/* Every page and locator shares one Playwright class, so a single hook on the
   first page covers each way a case takes a frame. */
function recordFrames(browser: Browser): Browser {
  if (!recorder || recording) return browser;
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    context.once("page", (first) => {
      if (recording) return;
      recording = true;
      for (const [prototype, pageOf] of [[Object.getPrototypeOf(first), (self: unknown) => self as Page],
        [Object.getPrototypeOf(first.locator("html")), (self: unknown) => (self as Locator).page()]] as const) {
        const screenshot = prototype.screenshot as (...options: unknown[]) => Promise<Buffer>;
        prototype.screenshot = async function (this: unknown, ...options: unknown[]) {
          const bytes = await screenshot.apply(this, options);
          recordedOrigins.get(URL.parse(pageOf(this).url())?.origin ?? "")?.(bytes);
          return bytes;
        };
      }
    });
    return context;
  };
  return browser;
}

/* The drivers launch through this, so the case that opened a browser can close it. */
export const caseChromium = {
  launch: (...args: Parameters<typeof chromium.launch>) => owned(async () => recordFrames(await chromium.launch(...args)), (browser) => browser.close()),
  launchServer: (...args: Parameters<typeof chromium.launchServer>) => owned(() => chromium.launchServer(...args), (server) => server.kill()),
  connect: (wsEndpoint: string, options?: ConnectOptions) => owned(async () => recordFrames(await chromium.connect(wsEndpoint, options)), (browser) => browser.close()),
};

/** WebKit for the cases that also draw there, as `caseChromium` is Chromium. */
export const caseWebkit = {
  launch: (...args: Parameters<typeof webkit.launch>) => owned(async () => recordFrames(await webkit.launch(...args)), (browser) => browser.close()),
};

export function browserCaseDeadline(declared: number): number {
  return Math.max(Math.round(declared * BROWSER_TIMEOUT_SCALE), BROWSER_TIMEOUT_FLOOR);
}

/** `test` for a gated browser driver; a disabled gate skips every case. */
export function browserCase(enabled: boolean) {
  return (name: string, body: () => void | Promise<unknown>, declared = 5_000) => {
    if (!enabled) return test.skip(name, body);
    const deadline = browserCaseDeadline(declared);
    test(name, async () => {
      const scope: CaseScope = { closers: [], expired: false };
      const run = caseScope.run(scope, () => Promise.resolve().then(body));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expiry = new Promise<"expired">((resolve) => { timer = setTimeout(() => resolve("expired"), deadline); });
      try {
        if (await Promise.race([run.then(() => "done" as const), expiry]) === "expired") {
          scope.expired = true;
          // The wait the case was stuck on rejects once its browser closes; its call log names it.
          const stuck = run.then(() => null, (error: unknown) => error);
          await closeAll(scope);
          const reason = await Promise.race([stuck, Bun.sleep(SETTLE_MS).then(() => null)]);
          const where = reason instanceof Error ? `\n${reason.message}` : "";
          throw new Error(`browser case timed out after ${deadline} ms; its browsers and fixture servers were closed before the next case${where}`);
        }
      } finally {
        clearTimeout(timer);
        await closeAll(scope);
      }
    }, deadline + 3 * SETTLE_MS);
  };
}

/** Real browser producer and real durable queue, with deliberately lagging catalogs. */
export async function captureAcceptedCreation(browser: Browser, out: string, phone: boolean) {
  const { execFileSync } = await import("node:child_process");
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/pipelines/route");
  const { GET } = await import("@/app/api/pipelines/[id]/route");
  const { GET: taskListGET } = await import("@/app/api/tasks/route");
  const { withPipelineMutation, loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { admitQueuedPipelineCreations, pipelineCreationQueueDir } = await import("@/lib/pipelines/creationQueue");
  const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
  const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
  const { projectForCwd } = await import("@/lib/scanner/describe");
  const { MAX_TASK_LENGTH } = await import("@/lib/pipelines/limits");
  const creationTitle = "Keep the accepted creation visible through catalog refresh and reload. ".repeat(MAX_TASK_LENGTH).slice(0, MAX_TASK_LENGTH);
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "accepted-browser-"));
  const repo = path.join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe", env: { ...process.env,
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" } });
  const unregister = registerPipelineTick(async () => {});
  const priorWait = process.env.LLV_PIPELINE_LOCK_WAIT_MS;
  process.env.LLV_PIPELINE_LOCK_WAIT_MS = "100";
  let server: Awaited<ReturnType<typeof serveEvidenceFixture>> | undefined;
  let release: (() => void) | undefined;
  let holder: Promise<unknown> | undefined;
  const results: unknown[] = [];
  // Freeze rendering beyond every creation in this bounded run. The real
  // server keeps its own clock; age labels must never describe future rows.
  const frameNow = new Date(Date.now() + 60 * 60 * 1000);
  try {
    git("init", "--template=", "--initial-branch=main", repo);
    fs.writeFileSync(path.join(repo, "README.md"), "Accepted creation fixture\n");
    git("-C", repo, "add", "README.md"); git("-C", repo, "-c", "commit.gpgsign=false", "commit", "-m", "Seed fixture");
    git("-C", repo, "remote", "add", "origin", "https://example.invalid/accepted-creation.git");
    const project = projectForCwd(repo)!;
    const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
    const { agentRegistry } = await import("@/lib/agent/registry");
    const { codexSessionRoots } = await import("@/lib/accounts/codex");
    const registry = agentRegistry();
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: repo, role: "builder", origin: { kind: "operator" } });
    if (begun.kind !== "created") throw new Error("fixture creator was refused");
    const sessionId = "00000000-0000-0000-0000-000000000000";
    const source = path.join(codexSessionRoots()[0], `caller-${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, JSON.stringify({ type: "session_meta", payload: { id: sessionId } }) + "\n");
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId },
      artifactPath: source, cwd: repo, accountId: "terra", status: "live", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw new Error("fixture creator did not settle");
    const controlTask: import("@/lib/tasks/types").BoardTask = { id: "accepted-control-task", project,
      text: "Preserve the two existing review lanes", status: "assigned", placement: "unplaced", assignments: [],
      createdAt: frameNow.toISOString(), updatedAt: frameNow.toISOString() };
    saveTasks([controlTask]);
    const controls: import("@/lib/pipelines/types").Pipeline[] = [];
    for (let index = 0; index < 3; index++) {
      const response = await POST(new NextRequest("http://127.0.0.1/api/pipelines", { method: "POST",
        headers: { host: "127.0.0.1", "content-type": "application/json", cookie: `llv_operator=${soloBrowserSession()}` },
        body: JSON.stringify({ task: `Existing review lane ${index + 1}`, repoDir: repo, src: source, autoStart: false,
          ...(index ? { taskIds: [controlTask.id] } : {}), stages: [{ id: "review", kind: "run", role: { roleId: "reviewer" }, prompt: "{{task}}", next: null }] }) }));
      expect(response.status, await response.clone().text()).toBe(201);
      controls.push((await response.json()).pipeline);
    }
    let posts = 0, catalogs = 0, showStored = false, retainLink = false;
    const readAnswers: Array<{ id: string; status: number; code?: string }> = [];
    let readMode: "normal" | "unavailable" | "denied" = "normal";
    let holdRead: Promise<void> | undefined;
    let releaseRead: (() => void) | undefined;
    const responses: Record<string, unknown> = {
      "/api/team": { mode: "solo", me: null, members: [], methods: {} },
      "/api/tasks": (request: Request) => taskListGET(new NextRequest(request)),
      "/fixture/config": () => Response.json({ task: creationTitle, repoDir: repo, src: source, autoStart: false,
        ...(retainLink ? { savedLink: { attachLink: "sample/project#7", kind: "issue" } } : {}),
        ...(phone && !retainLink ? { taskIds: [controlTask.id] } : {}),
        stages: [{ id: "implement", kind: "run", role: { roleId: "builder" }, prompt: "{{task}}", next: null }] }),
      "/api/files": () => {
        catalogs++;
        return Response.json({ files: [], pipelines: showStored ? loadPipelines() : controls, tasks: [controlTask], flows: [], workflows: [],
          projectCatalog: [{ project, displayName: "Atlas", conversations: 0, smt: 1 }], projectCwds: { [project]: repo },
          systemHealth: {} }, { headers: { ETag: `"catalog-${catalogs}"` } });
      },
      "/api/pipelines": async (request: Request) => {
        if (request.method !== "POST") return Response.json({ pipelines: showStored ? loadPipelines() : [] });
        posts++;
        const headers = new Headers(request.headers); headers.set("cookie", `llv_operator=${soloBrowserSession()}`);
        const response = await POST(new NextRequest(request.url, { method: "POST", headers, body: await request.text() }));
        const body = await response.clone().json();
        if (body.pipeline) responses[`/api/pipelines/${body.pipeline.id}`] = async (read: Request) => {
          if (holdRead) await holdRead;
          if (readMode !== "normal") return Response.json({ error: "read unavailable" }, { status: readMode === "denied" ? 403 : 503 });
          const answer = await GET(new NextRequest(read), { params: Promise.resolve({ id: body.pipeline.id }) });
          readAnswers.push({ id: body.pipeline.id, status: answer.status, code: (await answer.clone().json()).code });
          return answer;
        };
        return response;
      },
    };
    server = await serveEvidenceFixture(path.join(out, "bundle"), undefined, responses);
    for (const width of phone ? [390] : [900, 1440]) for (const locale of ["en", "uk"] as const)
      for (const theme of ["light", "dark"] as const) for (const outcome of ["materialized", "refused", "refused-revoked"] as const) {
        const terminal = outcome === "materialized" ? "materialized" : "refused";
        showStored = false;
        retainLink = terminal === "materialized";
        readMode = "normal";
        const beforePosts = posts;
        let acquired!: () => void;
        const ready = new Promise<void>(resolve => { acquired = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        holder = withPipelineMutation(async () => { acquired(); await held; });
        await ready;
        const { page, context, pageErrors } = await openFixture(browser,
          `${server.base}?scenario=accepted-creation&project=${encodeURIComponent(project)}`,
          { width, height: phone ? 844 : 900 }, theme, locale, "reduce", phone, 1, frameNow);
        try {
          await page.evaluate(project => {
            sessionStorage.setItem("llvDraftPane:accepted-control:text", "Keep this unsent agent draft intact.");
            localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: null, collapsed: { [project]: true }, placement: "top", width: null }));
          }, project);
          await page.reload();
          await page.waitForFunction(() => typeof (window as unknown as { createAcceptedEvidence?: unknown }).createAcceptedEvidence === "function");
          if (terminal === "refused") await page.evaluate(() => {
            const put = IDBObjectStore.prototype.put;
            Object.assign(window, { restoreCreationStorage: () => { IDBObjectStore.prototype.put = put; } });
            IDBObjectStore.prototype.put = function (value, key) {
              if (value?.creations?.entries?.length) throw new DOMException("Fixture storage refusal", "QuotaExceededError");
              return put.call(this, value, key!);
            };
          });
          const created = await page.evaluate(() => (window as unknown as { createAcceptedEvidence(): Promise<{ id?: string; accepted?: boolean; error?: string }> }).createAcceptedEvidence());
          expect(created.error).toBeUndefined(); expect(created.id).toBeTruthy();
          const visibleId = `[data-creation="${created.id}"], [data-pipeline="${created.id}"]`;
          await page.locator(visibleId).first().waitFor({ state: "attached" });
          const selector = `[data-creation="${created.id}"]`;
          const frames: unknown[] = [];
          const capture = async (state: string) => {
            const card = page.locator(selector).first(); await card.waitFor();
            await card.scrollIntoViewIfNeeded();
            expect(await page.locator(selector).count()).toBe(1);
            const geometry = await card.evaluate(element => {
              const range = document.createRange(); range.selectNodeContents(element);
              const rects = [...range.getClientRects()].filter(rect => rect.width && rect.height);
              const clipped: string[] = [];
              const contrast: number[] = [];
              const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
              const luminance = (color: number[]) => color.slice(0, 3).map(value => {
                const v = value / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
              }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) {
                const text = walker.currentNode;
                if (!text.textContent?.trim()) continue;
                const foreground = rgb(getComputedStyle(text.parentElement!).color);
                for (let parent = text.parentElement; parent; parent = parent.parentElement) {
                  const background = rgb(getComputedStyle(parent).backgroundColor);
                  if (background.length >= 3 && (background.length === 3 || background[3] === 1)) {
                    const a = luminance(foreground), b = luminance(background);
                    contrast.push((Math.max(a, b) + .05) / (Math.min(a, b) + .05)); break;
                  }
                }
                const leaf = document.createRange(); leaf.selectNodeContents(text);
                for (const rect of leaf.getClientRects()) for (let parent = text.parentElement; parent; parent = parent.parentElement) {
                  const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
                  if ((/(hidden|clip|auto|scroll)/.test(style.overflowX) && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1))
                    || (/(hidden|clip|auto|scroll)/.test(style.overflowY) && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1))) clipped.push(text.textContent!);
                }
              }
              return { whole: rects.every(rect => rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight),
                clipped, text: element.textContent, contrast,
                buttons: [...element.querySelectorAll("button")].map(button => button.getBoundingClientRect().height) };
            });
            expect(geometry.whole).toBe(true);
            expect(geometry.clipped).toEqual([]);
            expect(Math.min(...geometry.contrast)).toBeGreaterThanOrEqual(4.5);
            for (const height of geometry.buttons) expect(height).toBeGreaterThanOrEqual(44);
            frames.push({ state, geometry });
            expect(await page.evaluate(() => sessionStorage.getItem("llvDraftPane:accepted-control:text"))).toBe("Keep this unsent agent draft intact.");
            await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-${state}.png`) });
            if (phone) {
              expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches && navigator.maxTouchPoints > 0)).toBe(true);
              await page.locator(`[data-phone-card]:has(${selector})`).tap();
              const linked = terminal === "refused";
              const detail = page.locator(linked ? '[data-mobile2-screen="task"]' : '[data-mobile2-sheet="card"]');
              await detail.waitFor();
              expect(await detail.locator(selector).count()).toBe(1);
              await detail.locator(selector).scrollIntoViewIfNeeded();
              for (const button of await detail.locator(`${selector} button`).all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
              await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-${state}-detail.png`) });
              for (let step = 0; !linked && step < 5; step++) {
                await page.keyboard.press("Tab");
                expect(await detail.evaluate(element => element.contains(document.activeElement))).toBe(true);
              }
              await detail.locator(linked ? "[data-mobile2-back]" : "[data-mobile2-close]").tap();
              await detail.waitFor({ state: "detached" });
            }
          };
          if (created.accepted) await capture("accepted");
          if (terminal === "refused" && created.accepted) {
            await capture("persistence");
            await page.evaluate(() => (window as unknown as { restoreCreationStorage(): void }).restoreCreationStorage());
          }
          const beforeCatalogs = catalogs;
          for (let index = 0; index < 2; index++) {
            const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/files" && response.status() === 200);
            await page.evaluate(() => window.dispatchEvent(new Event("llv:pipelines-changed")));
            const catalog = await (await answered).json();
            expect(catalog.pipelines.some((row: { id: string }) => row.id === created.id)).toBe(false);
            await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
          }
          expect(catalogs - beforeCatalogs).toBeGreaterThanOrEqual(2);
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          expect(await page.locator(visibleId).count()).toBe(1);
          expect(created.accepted).toBe(true);
          await capture("lagging");
          readMode = "unavailable";
          await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
          await page.locator(`${selector}[data-creation-state="unavailable"]`).first().waitFor();
          await capture("unavailable");
          if (phone) await page.locator(`[data-phone-card]:has(${selector})`).tap();
          const detailSelector = terminal === "refused" ? '[data-mobile2-screen="task"]' : '[data-mobile2-sheet="card"]';
          const retry = phone ? page.locator(detailSelector).locator(`${selector} button`) : page.locator(`${selector} button`);
          // Opening a task subscribes to readback. Settle that unavailable
          // read before allowing the user's retry to recover the receipt.
          await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
          await retry.scrollIntoViewIfNeeded();
          const retryBox = await retry.boundingBox();
          expect(await retry.isEnabled()).toBe(true);
          readMode = "normal";
          if (phone) await page.touchscreen.tap(retryBox!.x + retryBox!.width / 2, retryBox!.y + retryBox!.height / 2);
          else await retry.click();
          await (phone ? page.locator(detailSelector) : page.locator("body")).locator(`${selector}[data-creation-state="lagging"]`).waitFor();
          if (phone) await page.locator(detailSelector).locator(terminal === "refused" ? "[data-mobile2-back]" : "[data-mobile2-close]").tap();
          holdRead = new Promise<void>(resolve => { releaseRead = resolve; });
          await page.reload();
          await page.locator('[data-creation-notice="restoring"]').waitFor();
          expect(await page.locator(selector).count()).toBe(0);
          await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-restoring.png`) });
          frames.push({ state: "restoring" });
          releaseRead!(); holdRead = undefined; releaseRead = undefined;
          await page.locator(selector).first().waitFor();
          await capture("reloaded");
          await page.goto("about:blank");
          await page.goBack();
          await page.locator(selector).first().waitFor();
          expect(posts - beforePosts).toBe(1);
          release!(); await holder; release = undefined; holder = undefined;
          if (terminal === "refused") {
            const file = path.join(pipelineCreationQueueDir(), `${created.id}.json`);
            const queued = JSON.parse(fs.readFileSync(file, "utf8"));
            queued.pipeline.stages[0].kind = "review-loop";
            fs.writeFileSync(file, JSON.stringify(queued));
          }
          if (terminal === "refused") {
            // Settle with the real drainer between the reader's exact opens.
            const open = fsPromises.open;
            let transitioned = false;
            const observer = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
              if (!transitioned && String(args[0]).endsWith(`${created.id}.refused.json`)) {
                transitioned = true;
                await admitQueuedPipelineCreations();
              }
              return open(...args);
            });
            try {
              await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
              expect(transitioned).toBe(true);
              expect(readAnswers.some(answer => answer.id === created.id && answer.status === 503)).toBe(true);
              await page.locator(`${selector}[data-creation-state="unavailable"]`).first().waitFor();
              await capture("refusal-transition");
            } finally { observer.mockRestore(); }
          } else await admitQueuedPipelineCreations();
          await admitQueuedPipelineCreations();
          await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
          if (terminal === "refused") {
            await page.locator(`${selector}[data-creation-state="refused"]`).first().waitFor();
            await capture("refused");
          } else {
            expect(loadPipelines().filter(pipeline => pipeline.id === created.id)).toHaveLength(1);
            await page.locator(`${selector}[data-creation-state="linkPending"]`).first().waitFor();
            await capture("link-pending");
            // Model a previously completed attachment whose acknowledgement
            // was lost. The visible action reads the same ID and sends no PATCH.
            savePipelines(loadPipelines().map(pipeline => pipeline.id === created.id ? { ...pipeline,
              workLinks: [{ repository: "sample/project", number: 7, kind: "issue", addedAt: frameNow.toISOString(), addedBy: "operator" }],
            } : pipeline));
            if (phone) await page.locator(`[data-phone-card]:has(${selector})`).tap();
            const action = phone ? page.locator('[data-mobile2-sheet="card"]').locator(`${selector} button`) : page.locator(`${selector} button`);
            if (phone) await action.tap(); else await action.click();
            if (phone) await page.locator('[data-mobile2-sheet="card"]').waitFor({ state: "detached" });
            await page.locator(`[data-pipeline="${created.id}"]`).first().waitFor();
            await page.locator(selector).waitFor({ state: "detached" });
            await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-stored.png`) });
            frames.push({ state: "stored" });
          }
          // Reload the actual terminal answer while the catalog still omits
          // this ID. The retained locator must read the same operation again.
          await page.reload();
          if (terminal === "refused") {
            await page.locator(`${selector}[data-creation-state="refused"]`).first().waitFor();
            await capture("refused-reloaded");
          } else {
            await page.locator(`[data-pipeline="${created.id}"]`).first().waitFor();
            expect(await page.locator(selector).count()).toBe(0);
            await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-stored-reloaded.png`) });
            frames.push({ state: "stored-reloaded" });
          }
          expect(posts - beforePosts).toBe(1); expect(pageErrors).toEqual([]);
          expect(loadPipelines().filter(pipeline => controls.some(control => control.id === pipeline.id))).toEqual(controls);
          expect(controls.filter(pipeline => pipeline.taskIds.includes(controlTask.id))).toHaveLength(2);
          if (outcome === "refused") {
            if (phone) await page.locator(`[data-phone-card]:has(${selector})`).tap();
            const dismiss = phone ? page.locator(detailSelector).locator(`${selector} button`) : page.locator(`${selector} button`);
            if (phone) await dismiss.tap(); else await dismiss.click();
            await page.waitForFunction(selector => !document.querySelector(selector), selector);
            if (phone) await page.locator(detailSelector).locator("[data-mobile2-back]").tap();
            await page.reload();
            await page.waitForFunction(() => typeof (window as unknown as { createAcceptedEvidence?: unknown }).createAcceptedEvidence === "function");
            expect(await page.locator(selector).count()).toBe(0);
            expect(posts - beforePosts).toBe(1);
          } else {
            readMode = "denied";
            // Keep the mounted page and its last confirmed authority intact.
            for (let index = 0; index < 2; index++) {
              const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/files" && response.status() === 200);
              await page.evaluate(() => window.dispatchEvent(new Event("llv:pipelines-changed")));
              await answered;
              await page.evaluate(() => (window as unknown as { refreshAcceptedEvidence(): Promise<void> }).refreshAcceptedEvidence());
            }
            await page.locator('[data-creation-notice="revoked"]').waitFor();
            expect(await page.locator(selector).count()).toBe(0);
            expect(await page.locator(`[data-pipeline="${created.id}"]`).count()).toBe(0);
            await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-revoked.png`) });
            frames.push({ state: "revoked" });
            readMode = "normal";
            await page.reload();
            await page.waitForFunction(() => typeof (window as unknown as { createAcceptedEvidence?: unknown }).createAcceptedEvidence === "function");
            expect(await page.locator(visibleId).count()).toBe(0);
            expect(posts - beforePosts).toBe(1);
          }
          results.push({ width, locale, theme, terminal, outcome, clock: frameNow.toISOString(), id: created.id, posts: posts - beforePosts, missingCatalogs: catalogs - beforeCatalogs,
            controls: controls.map(pipeline => pipeline.id), frames });
        } catch (error) {
          fs.writeFileSync(path.join(out, "failure.json"), JSON.stringify({ pageErrors, readAnswers,
            cards: await page.locator('[data-creation], [data-pipeline], .card[data-id]').evaluateAll(elements => elements.map(element => ({ html: element.outerHTML.slice(0, 2500) }))),
          }, null, 2));
          await page.screenshot({ path: path.join(out, `${width}-${locale}-${theme}-${outcome}-failure.png`) });
          fs.writeFileSync(path.join(out, "failure.txt"), await page.locator("body").innerText());
          throw error;
        } finally { releaseRead?.(); holdRead = undefined; releaseRead = undefined; await context.close(); release?.(); await holder; release = undefined; holder = undefined; }
      }
    fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2));
    return results;
  } finally {
    release?.(); await holder; server?.stop(); unregister();
    if (priorWait === undefined) delete process.env.LLV_PIPELINE_LOCK_WAIT_MS; else process.env.LLV_PIPELINE_LOCK_WAIT_MS = priorWait;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Linux's proc alias keeps Chrome's socket name short while its directory
 * remains inside the caller's isolated export. Only the browser gets TMPDIR. */
export function ownedBrowserSocketEnvironment() {
  const directory = fs.mkdtempSync(path.join(process.cwd(), ".browser-sockets-"));
  return { env: { ...process.env, TMPDIR: process.platform === "linux"
    ? `/proc/${process.pid}/cwd/${path.basename(directory)}` : directory },
    close: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

export async function captureProvisioningStepGeometry(browser: Browser, out: string, widths: number[]) {
  const { buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
  const { pipelineRoleLookup, resolvePipelineRole } = await import("@/lib/pipelines/roles");
  const { GET } = await import("@/app/api/pipelines/route");
  const { NextRequest } = await import("next/server");
  const now = Date.parse("2026-11-24T10:00:15Z");
  const at = new Date(now - 8000).toISOString();
  const id = "provision-geometry";
  const task = { id: "provision-task", text: "Prepare the release checkout", project: "atlas",
    status: "assigned", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at };
  const role = { roleId: "builder" as const };
  const resolved = resolvePipelineRole({ role }, "run", pipelineRoleLookup);
  if (!resolved.role) throw new Error(resolved.error);
  const lane = buildPipeline({ id, task: task.text, taskIds: [task.id], project: "atlas", repoDir: "/fixture/atlas",
    srcPath: null, srcConversationId: null, now: at,
    stages: [{ id: "build", kind: "run", role, effectiveRole: resolved.role, next: null, prompt: "{{task}}" }] });
  const update = (phase: "checking" | "timed-out" | "retrying" | "running") => {
    lane.state = phase === "running" ? "running" : "provisioning";
    if (phase === "running") delete lane.provisioningJob;
    else lane.provisioningJob = { version: 1, kind: "provision", token: "fixture-provision-owner",
      subject: "a".repeat(64), planSubject: "b".repeat(64), generation: phase === "retrying" ? 2 : 1,
      owner: { pid: 17, bootEpoch: "fixture-epoch", startIdentity: "fixture-start", instance: "fixture-instance", release: "fixture" },
      step: phase === "retrying" ? "verifyingCheckout" : "checkingDependencies", since: now - (phase === "retrying" ? 1000 : 8000),
      deadlineAt: now + 2000, executionDeadlineAt: now + 360_000, status: phase === "timed-out" ? "waiting" : "running",
      ...(phase === "retrying" ? { interruption: { step: "checkingDependencies", since: now - 13_000,
        deadlineAt: now - 5_000, observedAt: now - 5_000, reason: "provision-step-timeout" } } : {}),
      ...(phase === "timed-out" ? { retryAt: now + 5000, interruption: {
        step: "checkingDependencies", since: now - 8000, deadlineAt: now, observedAt: now, reason: "provision-step-timeout",
      }, blockingOwnerToken: "4f3a9c21-owner-fixture" } : {}),
    };
    savePipelines([lane]);
  };
  let sequence = 0;
  const server = await serveEvidenceFixture(path.join(process.env.TMPDIR!, "provision-geometry"), undefined, {
    "/api/team": { mode: "solo", me: null, members: [], methods: {} },
    "/api/tasks": { tasks: [task] },
    "/api/files": async () => {
      const answer = await GET(new NextRequest("http://127.0.0.1/api/pipelines"));
      if (!answer.ok) throw new Error("fixture pipeline list is unavailable");
      const value = await answer.json() as { pipelines: Pipeline[] };
      expect(value.pipelines).toHaveLength(1);
      expect(value.pipelines[0]?.provisioningJob).toBeUndefined();
      if (lane.state === "provisioning") {
        expect(value.pipelines[0]?.provisioningStep?.since).toBe(now - (lane.provisioningJob?.step === "verifyingCheckout" ? 1000 : 8000));
        if (lane.provisioningJob?.step === "verifyingCheckout") expect(value.pipelines[0]?.provisioningStep?.retrying).toBe(true);
      }
      return Response.json({ ...value, files: [], tasks: [task], flows: [], workflows: [],
        projectCatalog: [{ project: "atlas", displayName: "Atlas", conversations: 0, smt: 1 }],
        projectCwds: { atlas: "/fixture/atlas" }, systemHealth: {} }, { headers: { ETag: `"catalog-${++sequence}"` } });
    },
  });
  const frames = [];
  const reading = async (reason: Locator) => reason.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rectangles = [...range.getClientRects()];
    const clippedBy: string[] = [];
    const whole = rectangles.every(rect => {
      if (rect.left < -1 || rect.right > innerWidth + 1 || rect.top < -1 || rect.bottom > innerHeight + 1) {
        clippedBy.push("viewport");
        return false;
      }
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
        if ((/(clip|hidden|scroll|auto)/.test(style.overflowX) && (rect.left < box.left - 1 || rect.right > box.right + 1))
          || (/(clip|hidden|scroll|auto)/.test(style.overflowY) && (rect.top < box.top - 1 || rect.bottom > box.bottom + 1))) {
          clippedBy.push(parent.className?.toString() ?? "");
          return false;
        }
      }
      return true;
    });
    const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (color: number[]) => color.slice(0, 3).map(value => {
      const channel = value / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index]!, 0);
    const foreground = luminance(rgb(getComputedStyle(element).color));
    let contrast = 0;
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      const background = rgb(getComputedStyle(parent).backgroundColor);
      if (background.length !== 3 && background[3] !== 1) continue;
      const light = luminance(background);
      contrast = (Math.max(foreground, light) + .05) / (Math.min(foreground, light) + .05);
      break;
    }
    return { whole: rectangles.length > 0 && whole, clippedBy, contrast, text: element.textContent };
  });
  fs.mkdirSync(out, { recursive: true });
  try {
    for (const width of widths) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      update("checking");
      const phone = width === 390;
      const { page, context, pageErrors } = await openFixture(browser, "about:blank", { width, height: 900 }, theme, lang, "reduce", phone);
      try {
        page.setDefaultTimeout(8_000);
        await context.addInitScript(theme => {
          localStorage.setItem("llv-theme", theme);
          localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: null, collapsed: { atlas: true }, placement: "top", width: null }));
        }, theme);
        await page.clock.install({ time: new Date(now) });
        await page.goto(`${server.base}?scenario=board-timeline#p=atlas`);
        if (phone) await page.locator('[data-phone-kanban-tab="assigned"]').click();
        const selector = `[data-pipeline-reason="${id}"]`;
        const reason = page.locator(selector).first();
        const refresh = async () => {
          await page.evaluate(() => {
            window.dispatchEvent(new Event("llv:files-changed"));
            window.dispatchEvent(new Event("llv:pipelines-changed"));
          });
          await page.clock.runFor(500);
        };
        const phaseTexts = lang === "en" ? ["Checking dependency inputs", "Retry pending · Checking dependency inputs", "Retrying · Verifying the worktree"]
          : ["Перевірка вхідних даних залежностей", "Очікування повтору · Перевірка вхідних даних залежностей", "Повторна перевірка · Перевірка робочої копії"];
        for (const [index, phase] of (["checking", "timed-out", "retrying"] as const).entries()) {
          update(phase);
          if (index) await refresh();
          await reason.waitFor();
          await page.waitForFunction(({ selector, expected }) => document.querySelector(selector)?.textContent?.startsWith(expected),
            { selector, expected: phaseTexts[index]! });
          const geometry = await reading(reason);
          const name = `${width}-${lang}-${theme}-${phase}`;
          await page.screenshot({ path: path.join(out, name + ".png") });
          expect(geometry.whole, JSON.stringify(geometry)).toBe(true);
          expect(geometry.contrast).toBeGreaterThanOrEqual(4.5);
          if (phase === "timed-out") {
            expect(geometry.text).toMatch(lang === "en"
              ? / · \d+ s · Waiting: the step deadline expired · Owner token 4f3a9c21$/
              : / · \d+ с · Очікування: сплив строку кроку · Токен власника 4f3a9c21$/);
          } else expect(geometry.text).toMatch(lang === "en" ? / · \d+ s$/ : / · \d+ с$/);
          frames.push({ name, ...geometry });
          if (index === 0) {
            await page.clock.runFor(31_000);
            await page.waitForFunction(({ selector, text }) => document.querySelector(selector)?.textContent !== text,
              { selector, text: geometry.text });
          }
        }
        update("running");
        await refresh();
        await reason.waitFor({ state: "hidden" });
        await page.locator(`[data-pipeline="${id}"][data-lane-state="running"]`).first().waitFor();
        const name = `${width}-${lang}-${theme}-running`;
        await page.screenshot({ path: path.join(out, name + ".png") });
        frames.push({ name, cleared: true });
        expect(pageErrors).toEqual([]);
      } catch (error) {
        await page.screenshot({ path: path.join(out, `${width}-${lang}-${theme}-failure.png`) });
        throw error;
      } finally { await context.close(); }
    }
    fs.writeFileSync(path.join(out, "geometry.json"), JSON.stringify(frames, null, 2) + "\n");
    return frames.length;
  } finally { server.stop(); }
}

const evidenceHtml = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head>'
        + '<body><div id="root" style="height:100dvh;display:flex;flex-direction:column"></div><script type="module" src="/app.js"></script></body></html>';

export async function buildEvidenceAssets(
  outDir: string, entryFixture = "src/components/kanban/issue1695Evidence.fixture.tsx",
  options: { derivationTiming?: boolean; serialComposerPrerequisites?: boolean; isolationCounters?: boolean } = {},
) {
  /* Bundled in a separate process: inside the `bun test` process,
     `Bun.build` resolves the `@/` alias for some module graphs and not for
     others, and the fixture's graph is one of the others. The builder stubs
     server actions the way Next does for the client bundle (#2009). */
  const bundle = path.join(outDir, "bundle");
  const build = Bun.spawnSync([
    process.execPath, path.resolve("src/components/kanban/buildEvidenceFixture.ts"), path.resolve(entryFixture), bundle,
    ...(options.isolationCounters ? ["--isolation-counters"] : []),
    ...(options.serialComposerPrerequisites ? ["--serial-composer-prerequisites"] : []),
  ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, LLV_DERIVATION_TIMING: options.derivationTiming ? "1" : "0" } });
  if (build.exitCode !== 0) throw new Error(`fixture bundle failed: ${build.stderr.toString()}${build.stdout.toString()}`);
  const entry = path.join(bundle, `${path.basename(entryFixture).replace(/\.tsx?$/, "")}.js`);
  const css = await postcss([tailwind()]).process(fs.readFileSync("src/app/globals.css", "utf8"), { from: path.resolve("src/app/globals.css") });
  return { entry, css: css.css, html: evidenceHtml };
}

export async function serveEvidenceFixture(
  outDir: string,
  entryFixture = "src/components/kanban/issue1695Evidence.fixture.tsx",
  responses: Record<string, unknown> = {},
  options: { tls?: { key: string; cert: string; site: string }; derivationTiming?: boolean; serialComposerPrerequisites?: boolean; hostname?: "127.0.0.1" | "::1"; /** The case fills the fixture from a file outside the repository. */ outsideData?: boolean } = {},
): Promise<{ base: string; stop: () => void }> {
  const record = options.outsideData ? undefined : recorder?.fixture(entryFixture);
  const { entry, css } = await buildEvidenceAssets(outDir, entryFixture, options);
  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    tls: options.tls ? { key: options.tls.key, cert: options.tls.cert } : undefined,
    port: 0,
    // Browser Stop aborts an in-flight HTTP response. Bun's fixture adapter
    // needs the same aborted-request boundary the Next adapter supplies.
    error(error) {
      if (error.name === "AbortError") return new Response(null, { status: 499 });
      console.error(error);
      return new Response("fixture request failed", { status: 500 });
    },
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (Object.hasOwn(responses, pathname)) {
        const response = responses[pathname];
        return typeof response === "function" ? response(request) : Response.json(response);
      }
      if (pathname === "/api/task-icons") return Response.json({ icons: await taskIconNodes((searchParams.get("names") ?? "").split(",")) });
      /* The memory window asks for the profile kept on this machine; a case about something else has none. */
      if (pathname === "/api/memory-profile") return Response.json({ state: "none", profile: null, pausedBy: null });
      if (pathname === "/brand/delegatus-mark.svg") return new Response(Bun.file("public/brand/delegatus-mark.svg"), { headers: { "content-type": "image/svg+xml" } });
      if (pathname === "/app.js") return new Response(Bun.file(entry), { headers: { "content-type": "text/javascript" } });
      if (pathname === "/style.css") return new Response(css, { headers: { "content-type": "text/css" } });
      return new Response(
        evidenceHtml,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const hostname = options.tls?.site ?? (options.hostname === "::1" ? "[::1]" : "127.0.0.1");
  const origin = `${options.tls ? "https" : "http"}://${hostname}:${server.port}`;
  if (record) recordedOrigins.set(origin, record);
  const stop = () => { recordedOrigins.delete(origin); return server.stop(true); };
  adopt(stop);
  return { base: `${origin}/`, stop };
}

export async function openFixture(
  browser: Browser,
  url: string,
  viewport: { width: number; height: number },
  scheme: "light" | "dark",
  /* The Viewer reads its language from `llv_lang` in localStorage, so a case
     that gates both languages seeds it before the first render (#1743). */
  lang?: "en" | "uk",
  /* A surface whose resting state is drawn by an animation has a second
     rendering under `prefers-reduced-motion`, and a case that gates the one
     the motion leaves behind has to ask for it (#1798). */
  motion: "no-preference" | "reduce" = "no-preference",
  /* A phone has a coarse pointer, and several controls in this product are
     sized off `(pointer: coarse)` rather than off width (#1439). A 390px
     context with a mouse is therefore NOT a phone, and a case that measures
     phone geometry has to say so (send-latency slice 3). */
  touch = false,
  /* A drawing a few pixels across (the model glyphs) is read at the density
     an operator's screen draws it; everything else is measured at 1. */
  deviceScaleFactor = 1,
  now?: Date,
  frozenAt?: Date,
) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor, colorScheme: scheme, reducedMotion: motion,
    ...(now ? { timezoneId: "UTC" } : {}),
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  if (lang) await context.addInitScript(`try { localStorage.setItem("llv_lang", ${JSON.stringify(lang)}); } catch {}`);
  const page = await context.newPage();
  if (now) await page.clock.setFixedTime(now);
  if (frozenAt) {
    await page.clock.install({ time: frozenAt });
    await page.clock.pauseAt(frozenAt);
  }
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(url);
  return { context, page, pageErrors };
}

/** Dialogs a case opens by the window event their buttons send. */
const EVENT_DIALOGS = {
  "delegatus:open-linked-settings": "[data-linked-settings]",
  "delegatus:open-external-relay-settings": "[data-external-relay-settings]",
  "llv:open-self-update": "[data-self-update-dialog]",
  "llv:open-onboarding": "[data-onboarding-dialog]",
} as const;

/** Sends the event until its dialog is drawn. The page may still be on its first
    paint when a case gets here, before the dialog's host listens. The hosts only
    set their open state, so a repeat changes nothing. */
export async function openEventDialog(page: Page, event: keyof typeof EVENT_DIALOGS, detail?: { mode: string; step: string | null }) {
  await page.waitForFunction(({ event, dialog, detail }) => {
    if (document.querySelector(dialog)) return true;
    window.dispatchEvent(new CustomEvent(event, { detail }));
    return false;
  }, { event, dialog: EVENT_DIALOGS[event], detail }, { polling: 50 });
}

export async function captureSecretRequestCards(browser: Browser, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  const bundle = fs.mkdtempSync(path.join(process.cwd(), ".secret-request-fixture-"));
  const server = await serveEvidenceFixture(bundle);
  const readings: unknown[] = [];
  const failures: string[] = [];
  const envId = `sr_${"2".repeat(32)}`;
  const dummy = "demo-value-only";
  const changedPath = "/workspace/atlas/integrations/report-service/local/.env";
  try {
    for (const width of phone ? [390] : [800, 1440]) {
      for (const language of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const tag = `${width}-${language}-${scheme}`;
        const fixture = `${server.base}?decisions=secrets&lang=${language}`;
        const { context, page, pageErrors } = await openFixture(browser, fixture, { width, height: phone ? 844 : 900 }, scheme,
          language, "reduce", phone, 1, new Date("2026-11-26T18:00:00Z"));
        const frame = (name: string) => page.screenshot({ path: path.join(out, `${tag}-${name}.png`) });
        const strip = page.locator('[data-decision-strip="3"]');
        try {
          if (phone) await page.locator("[data-mobile2-seat-open]").click();
          else {
            const seat = page.locator("[data-kanban-seat]");
            await seat.waitFor();
            for (let index = 0; index < 3 && await page.locator("[data-attention-toast-dismiss]").count(); index++) {
              await page.locator("[data-attention-toast-dismiss]").first().click();
            }
            if (await seat.getAttribute("data-collapsed") === "1") await seat.locator("[data-seat-collapse]").click();
            await page.locator('[data-decision-strip="3"], [data-decision-tab-count="3"]').first().waitFor();
            if (!await strip.isVisible()) await page.locator('[data-report-log-toggle="open"]').click();
          }
          await strip.waitFor();
          expect((await strip.textContent())?.trim()).toBe(translate(language, "decisions.waiting", { count: 3 }));
          await frame("01-strip");
          await strip.click();
          const scope = page.locator(phone ? '[data-mobile2-sheet="decisions"]' : '[data-decision-column="decisions"]');
          const card = scope.locator("[data-secret-request]");
          const field = card.locator("input");
          const save = card.locator("[data-secret-save]");
          const heights = new Map<string, number>();
          const geometry = async (state: string) => {
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            const reading = await card.evaluate(node => {
              const boundary = node.closest("[data-decision-list]")!.getBoundingClientRect();
              const box = node.getBoundingClientRect();
              const decline = node.parentElement!.querySelector("[data-secret-decline]")!.getBoundingClientRect();
              const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
              let clipped = 0;
              for (let text = walker.nextNode(); text; text = walker.nextNode()) {
                if (!text.textContent?.trim()) continue;
                /* A line cut short on purpose ends in an ellipsis inside its own box. */
                const owner = text.parentElement!;
                const style = getComputedStyle(owner);
                if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") {
                  const own = owner.getBoundingClientRect();
                  if (own.left < box.left - 1 || own.right > box.right + 1) clipped++;
                  continue;
                }
                const range = document.createRange();
                range.selectNode(text);
                for (const line of range.getClientRects()) {
                  if (line.left < box.left - 1 || line.right > box.right + 1) clipped++;
                }
              }
              /* The header says what it writes to on one line (operator, 2026-11-26). */
              const titleLines = new Set([...node.querySelectorAll("[data-secret-title] > span")].map(part => Math.round(part.getBoundingClientRect().top))).size;
              return { width: box.width, height: box.height, clipped, titleLines, overflow: node.scrollWidth - node.clientWidth,
                top: box.top, declineBottom: decline.bottom, listTop: boundary.top, listBottom: boundary.bottom,
                actionsVisible: box.top >= boundary.top - 1 && decline.bottom <= Math.min(boundary.bottom, innerHeight) + 1 };
            });
            readings.push({ tag, state, ...reading });
            expect(reading.titleLines, `${tag} ${state}: header on one line`).toBe(1);
            heights.set(state, reading.height);
            expect(reading.clipped).toBe(0);
            expect(reading.overflow).toBeLessThanOrEqual(1);
            expect(reading.actionsVisible, JSON.stringify({ tag, state, ...reading })).toBe(true);
          };
          /* A request stands as its short card until the operator opens it. */
          await scope.locator(`[data-decision-row="sr_${"1".repeat(32)}"]`).click();
          await card.waitFor();
          expect(await card.getAttribute("data-secret-request")).toBe(`sr_${"1".repeat(32)}`);
          expect(await scope.locator("[data-decision-tab-count]").textContent()).toBe("3");
          await geometry("file");
          await frame("02-file");
          await scope.locator(`[data-decision-row="${envId}"]`).click();
          await scope.locator(`[data-secret-request="${envId}"]`).waitFor();
          await geometry("env");
          expect(Math.abs(heights.get("env")! - heights.get("file")!), `${tag}: the env card is as tall as the file card`).toBeLessThanOrEqual(1);
          await frame("03-env");
          await field.fill(dummy);
          await card.locator('button[aria-pressed="false"]').click();
          expect(await field.getAttribute("type")).toBe("text");
          await frame("04-revealed-demo");

          const received = Promise.withResolvers<{ type: string | undefined; revision: string | undefined; intact: boolean }>();
          const respond = Promise.withResolvers<void>();
          await page.route(`**/api/secret-requests/${envId}/value`, async route => {
            const request = route.request();
            received.resolve({ type: request.headers()["content-type"], revision: request.headers()["x-llv-secret-revision"],
              intact: request.postDataBuffer()?.equals(Buffer.from(dummy)) ?? false });
            await respond.promise;
            await route.fulfill({ status: 409, json: { code: "secret_destination_changed", secretRequests: await page.evaluate(async () => {
              window.dispatchEvent(new Event("fixture-secret-destination-changed"));
              const response = await fetch("/api/projects/decisions?project=atlas");
              return (await response.json()).secretRequests;
            }) } });
          });
          try {
            await save.click();
            expect(await received.promise).toEqual({ type: "application/octet-stream", revision: "b".repeat(64), intact: true });
            expect(await field.inputValue()).toBe("");
            expect(await field.getAttribute("type")).toBe("password");
            expect(await save.isDisabled()).toBe(true);
            await frame("05-saving");
          } finally { respond.resolve(); }
          await card.getByRole("alert").waitFor();
          expect(await card.locator("[data-secret-destination]").textContent()).toBe(changedPath);
          /* The alert asks to review the new destination, so the path stands beside it, not under Details. */
          const changed = card.locator("[role=alert] [data-secret-changed-destination]");
          expect(await changed.isVisible()).toBe(true);
          expect(await changed.textContent()).toBe(changedPath);
          expect(await field.inputValue()).toBe("");
          expect((await card.innerHTML()).includes(dummy)).toBe(false);
          await geometry("refused");
          await frame("06-refused");
          expect(pageErrors).toEqual([]);
          if (language === "en" && scheme === "light") {
            await page.goto(`${fixture}&project=atlas&secretRequest=${envId}`);
            await page.locator(`[data-secret-request="${envId}"] input[type="password"]`).waitFor();
          }
        } catch (error) {
          await frame("failed").catch(() => {});
          failures.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      }
    }
    fs.writeFileSync(path.join(out, `${phone ? "phone" : "desktop"}-geometry.json`), JSON.stringify(readings, null, 2) + "\n");
    expect(failures, failures.join("\n")).toEqual([]);
    return readings.length;
  } finally {
    server.stop();
    fs.rmSync(bundle, { recursive: true, force: true });
  }
}

/** The secret request's outcomes and its Needs-you entry, drawn through the same fixture as the cards above:
 *  the ordinary decision beside the request, the saved, declined and expired answers, and the entry in the
 *  Needs-you panel (desktop) or sheet (phone) with the link that opens the request. Each frame is measured
 *  from text ranges inside the list's own box. */
export async function captureSecretRequestOutcomes(browser: Browser, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  const bundle = fs.mkdtempSync(path.join(process.cwd(), ".secret-request-outcomes-"));
  const server = await serveEvidenceFixture(bundle);
  const failures: string[] = [];
  const readings: unknown[] = [];
  const first = `sr_${"1".repeat(32)}`;
  const second = `sr_${"2".repeat(32)}`;
  const value = "demo-value-only";
  const sizes = phone ? [{ width: 390, height: 844 }] : [{ width: 1000, height: 700 }, { width: 1440, height: 900 }];
  try {
    for (const size of sizes) for (const language of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
      const tag = `${size.width}-${language}-${scheme}`;
      const fixture = `${server.base}?decisions=secrets&lang=${language}`;
      const open = async () => {
        const opened = await openFixture(browser, fixture, size, scheme, language, "reduce", phone, 1, new Date("2026-11-26T18:00:00Z"));
        const { page } = opened;
        if (phone) await page.locator("[data-mobile2-seat-open]").click();
        else {
          const seat = page.locator("[data-kanban-seat]");
          await seat.waitFor();
          for (let index = 0; index < 3 && await page.locator("[data-attention-toast-dismiss]").count(); index++) {
            await page.locator("[data-attention-toast-dismiss]").first().click();
          }
          if (await seat.getAttribute("data-collapsed") === "1") await seat.locator("[data-seat-collapse]").click();
          await page.locator('[data-decision-strip="3"], [data-decision-tab-count="3"]').first().waitFor();
          if (!await page.locator('[data-decision-strip="3"]').isVisible()) await page.locator('[data-report-log-toggle="open"]').click();
        }
        return opened;
      };
      const scopeOf = (page: Page) => page.locator(phone ? '[data-mobile2-sheet="decisions"]' : '[data-decision-column="decisions"]');
      const showDecisions = async (page: Page) => {
        await page.locator('[data-decision-strip="3"]').click();
        await scopeOf(page).locator(`[data-decision-row="${first}"]`).click();
        await scopeOf(page).locator(`[data-secret-request="${first}"]`).waitFor();
      };
      /* Whole text lines of `selector` inside the list's own box: no line cut by its top or bottom edge. */
      const whole = (page: Page, selector: string) => page.evaluate((query) => {
        const list = document.querySelector("[data-decision-list]")!.getBoundingClientRect();
        const node = document.querySelector(query);
        if (!node) return { found: false, whole: false, lines: 0 };
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let lines = 0;
        let whole = true;
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNode(text);
          for (const line of range.getClientRects()) {
            lines++;
            if (line.top < list.top - 0.5 || line.bottom > list.bottom + 0.5) whole = false;
          }
        }
        return { found: true, whole, lines };
      }, selector);
      const wait = async (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const answerWith = async (page: Page, kind: "value" | "decline", status: number, code?: string) => {
        await page.route(`**/api/secret-requests/*/${kind}`, async route => {
          const id = new URL(route.request().url()).pathname.split("/")[3]!;
          const remaining = await page.evaluate(async (closed) => {
            window.dispatchEvent(new CustomEvent("fixture-secret-closed", { detail: closed }));
            return (await (await fetch("/api/projects/decisions?project=atlas")).json()).secretRequests;
          }, id);
          await route.fulfill({ status, json: { ...(code ? { code } : {}), secretRequests: remaining } });
        });
      };
      const outcome = async (name: string, kind: "value" | "decline", status: number, text: string, code?: string) => {
        const { context, page, pageErrors } = await open();
        const frame = (suffix: string) => page.screenshot({ path: path.join(out, `${tag}-${name}${suffix}.png`) });
        try {
          await showDecisions(page);
          const scope = scopeOf(page);
          await answerWith(page, kind, status, code);
          if (kind === "value") {
            await scope.locator(`[data-secret-request="${first}"] input`).fill(value);
            await scope.locator("[data-secret-save]").click();
          } else await scope.locator("[data-secret-decline]").click();
          await scope.locator("[data-decision-feedback]").waitFor();
          await scope.locator(`[data-decision-row="${second}"]`).waitFor();
          await wait(page);
          expect((await scope.locator("[data-decision-feedback]").textContent())?.trim()).toBe(text);
          const status_ = await whole(page, "[data-decision-feedback]");
          const title = await whole(page, `[data-decision-row="${second}"] [data-wait-reason]`);
          readings.push({ tag, state: name, status: status_, title });
          expect(status_, JSON.stringify({ tag, name, status_ })).toMatchObject({ found: true, whole: true });
          expect(title, JSON.stringify({ tag, name, title })).toMatchObject({ found: true, whole: true });
          expect(pageErrors).toEqual([]);
          await frame("");
        } catch (error) {
          await frame("-failed").catch(() => {});
          failures.push(`${tag} ${name}: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      };
      const target = (id: string) => id === first ? "report-token.txt" : "REPORT_SERVICE_TOKEN → .env";
      const t = (key: Parameters<typeof translate>[1], values?: Record<string, string>) => translate(language, key, values);
      /* The words a surface reads as: a line may break before the arrow, never between it and the file. */
      const arrow = (text: string) => text.replace(" → ", " →\u00a0");
      await outcome("c02-saved", "value", 200, t("secretRequest.saved", { target: arrow(target(first)) }));
      await outcome("c03-expired", "value", 409, t("secretRequest.closed.secret_expired", { target: arrow(target(first)) }), "secret_expired");
      await outcome("c06-declined", "decline", 200, t("secretRequest.declined", { target: arrow(target(first)) }));

      /* The ordinary decision beside the request: one open-card treatment. */
      {
        const { context, page } = await open();
        try {
          await showDecisions(page);
          const scope = scopeOf(page);
          const secretStyle = await scope.locator("[data-secret-request]").evaluate(node => ({
            border: getComputedStyle(node).borderTopColor, head: getComputedStyle(node.querySelector("header")!).backgroundColor,
            time: Boolean(node.querySelector("header time")) }));
          const title = scope.locator("[data-secret-title]");
          const env = scope.locator(`[data-decision-row="${second}"]`);
          await env.click();
          await scope.locator(`[data-secret-request="${second}"]`).waitFor();
          const together = await scope.locator("[data-secret-title]").evaluate(node => {
            const tops = new Set<number>();
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            for (let text = walker.nextNode(); text; text = walker.nextNode()) {
              const range = document.createRange();
              range.selectNode(text);
              for (const line of range.getClientRects()) tops.add(Math.round(line.top));
            }
            return tops.size;
          });
          expect(together, `${tag}: "KEY → file" shares one line`).toBe(1);
          /* The open title is one line of two spans, so both its spaces are unbreakable. */
          expect(await title.textContent()).toBe(target(second).replace(" → ", "\u00a0→\u00a0"));
          expect(await scope.locator(`[data-secret-request="${second}"] [data-decision-collapse]`).getAttribute("aria-label")).toContain(t("secretRequest.titleFor", { target: arrow(target(second)) }));
          const requester = (await scope.locator("[data-secret-request] dl dd").first().textContent()) ?? "";
          expect(requester, `${tag}: requester line`).not.toMatch(/codex|configure|\bintegration\b/);
          const ordinary = scope.locator("[data-decision-row]:not([data-decision-row^='sr_'])").first();
          await ordinary.click();
          await scope.locator('[data-decision-card="open"]').waitFor();
          const decisionStyle = await scope.locator('[data-decision-card="open"]').evaluate(node => ({
            border: getComputedStyle(node).borderTopColor, head: getComputedStyle(node.querySelector("header")!).backgroundColor,
            time: Boolean(node.querySelector("header time")) }));
          expect(secretStyle.border).toBe(decisionStyle.border);
          expect(secretStyle.head).toBe(decisionStyle.head);
          expect([secretStyle.time, decisionStyle.time]).toEqual([true, true]);
          await wait(page);
          await page.screenshot({ path: path.join(out, `${tag}-c01-ordinary-decision.png`) });
          await scope.locator(`[data-decision-row="${second}"]`).click();
          await scope.locator(`[data-secret-request="${second}"]`).waitFor();
          await wait(page);
          /* By default the card says one line of reason over the field, Save and Decline; the rest is folded. */
          const card = scope.locator(`[data-secret-request="${second}"]`);
          expect(await card.locator("[data-secret-details]").evaluate(node => (node as HTMLDetailsElement).open)).toBe(false);
          expect(await card.locator("[data-secret-hint]").count()).toBe(0);
          expect(await card.locator("[data-secret-reason]").evaluate(node => node.getClientRects().length)).toBe(1);
          await page.screenshot({ path: path.join(out, `${tag}-c01b-open-secret-request.png`) });
          await card.locator("input").fill("short$");
          await card.locator('[data-secret-hint="env"]').waitFor();
          await wait(page);
          await page.screenshot({ path: path.join(out, `${tag}-c01c-invalid-value.png`) });
          await card.locator("input").fill("");
          await card.locator("[data-secret-details] summary").click();
          await card.locator("[data-secret-destination]").waitFor({ state: "visible" });
          await card.locator("[data-secret-details]").scrollIntoViewIfNeeded();
          await wait(page);
          await page.screenshot({ path: path.join(out, `${tag}-c01d-details-open.png`) });
        } catch (error) {
          await page.screenshot({ path: path.join(out, `${tag}-c01-failed.png`) }).catch(() => {});
          failures.push(`${tag} c01: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      }

      /* The Needs-you entry, and the link from it to the request. */
      {
        const { context, page } = await open();
        try {
          await page.locator(phone ? '[data-mobile2-open="attention"]' : "[data-attention-count]").first().click();
          /* «Needs you» opens the Legatus column on the desktop and its sheet on the phone; a request is a row there. */
          /* Both stand as short cards, told apart by what each asks the secret for. */
          const list = `${phone ? '[data-mobile2-sheet="attention"]' : "[data-legatus-column]"} [data-decision-list]`;
          const rows = page.locator(`${list} :is([data-decision-row^="sr_"], [data-secret-request])`);
          await rows.first().waitFor();
          expect(await rows.count()).toBe(2);
          const texts = await rows.evaluateAll(nodes => nodes.map(node => node.textContent ?? ""));
          expect(new Set(texts).size, `${tag}: two requests read differently: ${JSON.stringify(texts)}`).toBe(2);
          await rows.first().scrollIntoViewIfNeeded();
          await wait(page);
          await page.screenshot({ path: path.join(out, `${tag}-${phone ? "c04" : "c07"}-needs-you.png`) });
          /* The folded request opens in place: its card takes the row's place. */
          const folded = page.locator(`${list} [data-decision-row^="sr_"]`).first();
          const opening = await folded.getAttribute("data-decision-row");
          await folded.click();
          await page.locator(`${list} [data-decision-row="${opening}"]`).waitFor({ state: "detached" });
          await page.locator(`${list} [data-secret-request]`).first().waitFor();
          await wait(page);
          await page.screenshot({ path: path.join(out, `${tag}-c05-opened-from-needs-you.png`) });
        } catch (error) {
          await page.screenshot({ path: path.join(out, `${tag}-c04-failed.png`) }).catch(() => {});
          failures.push(`${tag} needs-you: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      }
    }
    fs.writeFileSync(path.join(out, `${phone ? "phone" : "desktop"}-outcomes.json`), JSON.stringify(readings, null, 2) + "\n");
    expect(failures, failures.join("\n")).toEqual([]);
    return readings.length;
  } finally {
    server.stop();
    fs.rmSync(bundle, { recursive: true, force: true });
  }
}

/** The secret request cards with long names (`&decisions=secrets-long`): a 54-character file and a 57-character variable
 *  written to `.env`. Read from rendered boxes and text ranges: the title ends left of the time, the short file name
 *  stays whole in the card, the folded row and the saved status, a folded row keeps room above and below its wrapped
 *  title, the saved status stays inside the list, and the last line of the open Details has room under it. */
export async function captureSecretRequestLongNames(browser: Browser, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  const bundle = fs.mkdtempSync(path.join(process.cwd(), ".secret-request-long-"));
  const server = await serveEvidenceFixture(bundle);
  const failures: string[] = [];
  const readings: unknown[] = [];
  const file = `sr_${"3".repeat(32)}`;
  const env = `sr_${"4".repeat(32)}`;
  try {
    for (const width of phone ? [320, 390, 600] : [1000, 1440]) for (const language of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
      const tag = `${width}-${language}-${scheme}`;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?decisions=secrets-long&lang=${language}`,
        { width, height: phone ? 844 : 900 }, scheme, language, "reduce", phone, 1, new Date("2026-11-26T18:00:00Z"));
      const frame = (name: string) => page.screenshot({ path: path.join(out, `${tag}-${name}.png`) });
      try {
        if (phone) await page.locator("[data-mobile2-seat-open]").click();
        else {
          const seat = page.locator("[data-kanban-seat]");
          await seat.waitFor();
          for (let index = 0; index < 3 && await page.locator("[data-attention-toast-dismiss]").count(); index++) {
            await page.locator("[data-attention-toast-dismiss]").first().click();
          }
          if (await seat.getAttribute("data-collapsed") === "1") await seat.locator("[data-seat-collapse]").click();
          await page.locator('[data-decision-strip="5"], [data-decision-tab-count="5"]').first().waitFor();
          if (!await page.locator('[data-decision-strip="5"]').isVisible()) await page.locator('[data-report-log-toggle="open"]').click();
        }
        await page.locator('[data-decision-strip="5"]').click();
        const scope = page.locator(phone ? '[data-mobile2-sheet="decisions"]' : '[data-decision-column="decisions"]');
        await scope.locator("[data-secret-request]").waitFor();
        const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        /* How many lines «→ .env» takes, read from its own characters: 1 when the arrow and the file stay together. */
        const arrowLines = (selector: string) => scope.locator(selector).evaluate(node => {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const at = text.textContent!.indexOf("→");
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(text, at);
            range.setEnd(text, text.textContent!.indexOf(".env", at) + 4);
            return new Set([...range.getClientRects()].filter(r => r.width > 0.5).map(r => Math.round(r.top))).size;
          }
          return 0;
        });
        /* A wrapped folded row keeps at least 8 px between its text and each border, and a one-line row stays 44 px. */
        const row = await scope.locator(`[data-decision-row="${file}"]`).evaluate(node => {
          const box = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node.querySelector(":scope > span")!);
          const lines = [...range.getClientRects()].filter(r => r.width > 0.5);
          const top = Math.min(...lines.map(r => r.top));
          const bottom = Math.max(...lines.map(r => r.bottom));
          return { above: top - box.top, below: box.bottom - bottom, lines: new Set(lines.map(r => Math.round(r.top))).size, height: box.height };
        });
        readings.push({ tag, state: "folded-long", ...row });
        if (row.lines > 1) {
          expect(row.above, `${tag}: room above the wrapped title`).toBeGreaterThanOrEqual(8);
          expect(row.below, `${tag}: room below the wrapped title`).toBeGreaterThanOrEqual(8);
        } else expect(row.height, `${tag}: a one-line row stays 44 px`).toBeGreaterThanOrEqual(44);
        await frame("01-folded");
        for (const [id, state] of [[file, "file"], [env, "env"]] as const) {
          if (await scope.locator(`[data-secret-request="${id}"]`).count() === 0) {
            await scope.locator(`[data-decision-row="${id}"]`).click();
            await scope.locator(`[data-secret-request="${id}"]`).waitFor();
          }
          await settle();
          if (state === "file") expect(await arrowLines(`[data-decision-row="${env}"]`), `${tag}: «→ .env» on one line in the folded row`).toBe(1);
          const card = scope.locator(`[data-secret-request="${id}"]`);
          const head = await card.evaluate(node => {
            const box = node.getBoundingClientRect();
            const title = node.querySelector<HTMLElement>("[data-secret-title]")!;
            const time = node.querySelector("header time")!.getBoundingClientRect();
            const chevron = node.querySelector("[data-decision-collapse] > svg:last-child")!.getBoundingClientRect();
            const last = title.lastElementChild as HTMLElement;
            return { titleRight: title.getBoundingClientRect().right, timeLeft: time.left, timeRight: time.right,
              chevronRight: chevron.right, cardRight: box.right, fileCut: last.scrollWidth > last.clientWidth + 0.5, text: title.textContent ?? "" };
          });
          readings.push({ tag, state, ...head });
          expect(head.titleRight, `${tag} ${state}: the title ends left of the time`).toBeLessThanOrEqual(head.timeLeft + 0.5);
          expect(head.chevronRight, `${tag} ${state}: time and chevron stay inside the card`).toBeLessThanOrEqual(head.cardRight + 0.5);
          if (state === "env") {
            expect(head.fileCut, `${tag}: «→ .env» stays whole`).toBe(false);
            expect(head.text).toContain(" → .env");
          }
          if (state === "file") expect(head.text).toContain("remote-desktop");
          /* The last line of the open Details has room under it. */
          await card.locator("[data-secret-details] summary").click();
          await settle();
          const gap = await card.evaluate(node => {
            const bottoms: number[] = [];
            const walker = document.createTreeWalker(node.querySelector("[data-secret-details] dl")!, NodeFilter.SHOW_TEXT);
            for (let text = walker.nextNode(); text; text = walker.nextNode()) {
              if (!text.textContent?.trim()) continue;
              const range = document.createRange();
              range.selectNode(text);
              for (const line of range.getClientRects()) bottoms.push(line.bottom);
            }
            return node.getBoundingClientRect().bottom - Math.max(...bottoms);
          });
          readings.push({ tag, state: `${state}-details`, gap });
          expect(gap, `${tag} ${state}: room under the last Details line`).toBeGreaterThanOrEqual(8);
          await frame(`02-${state}-details`);
          await card.locator("[data-secret-details] summary").click();
        }

        /* Answering the long variable's request: the status line stays inside the list. */
        await page.route("**/api/secret-requests/*/value", async route => {
          const closed = new URL(route.request().url()).pathname.split("/")[3]!;
          const remaining = await page.evaluate(async (id) => {
            window.dispatchEvent(new CustomEvent("fixture-secret-closed", { detail: id }));
            return (await (await fetch("/api/projects/decisions?project=atlas")).json()).secretRequests;
          }, closed);
          await route.fulfill({ status: 200, json: { secretRequests: remaining } });
        });
        await scope.locator(`[data-secret-request="${env}"] input`).fill("demo-value-only");
        await scope.locator(`[data-secret-request="${env}"] [data-secret-save]`).click();
        await scope.locator("[data-decision-feedback]").waitFor();
        await settle();
        const status = await page.evaluate(() => {
          const list = document.querySelector("[data-decision-list]")!.getBoundingClientRect();
          const node = document.querySelector("[data-decision-feedback]")!;
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
          let outside = 0;
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const range = document.createRange();
            range.selectNode(text);
            for (const line of range.getClientRects()) if (line.left < list.left - 0.5 || line.right > list.right + 0.5) outside++;
          }
          return { outside, text: node.textContent ?? "" };
        });
        readings.push({ tag, state: "saved-long", ...status });
        expect(status.outside, `${tag}: every line of the status is inside the list`).toBe(0);
        expect(await arrowLines("[data-decision-feedback]"), `${tag}: «→ .env» on one line in the status`).toBe(1);
        await frame("03-saved");
        expect(pageErrors).toEqual([]);
      } catch (error) {
        await frame("failed").catch(() => {});
        failures.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`);
      } finally { await context.close(); }
    }
    fs.writeFileSync(path.join(out, `${phone ? "phone" : "desktop"}-long-names.json`), JSON.stringify(readings, null, 2) + "\n");
    expect(failures, failures.join("\n")).toEqual([]);
    return readings.length;
  } finally {
    server.stop();
    fs.rmSync(bundle, { recursive: true, force: true });
  }
}

/** A finger that starts on a card of a «Needs you» list scrolls what holds the list: the body of either phone
 *  sheet, or the phone Legatus screen. On a short phone screen that is the only way to Save, to the end of Details
 *  and to Answer. Only real touch events move anything here, with no `scrollIntoView` or `scrollTop`. The desktop
 *  column and the desktop Legatus list scroll themselves and keep their containment. */
export async function captureSecretRequestDrag(browser: Browser, out: string) {
  fs.mkdirSync(out, { recursive: true });
  const bundle = fs.mkdtempSync(path.join(process.cwd(), ".secret-request-drag-"));
  const server = await serveEvidenceFixture(bundle);
  const readings: Record<string, unknown>[] = [];
  const failures: string[] = [];
  /* The second request: opened under the first one's folded row, its card reaches furthest down the sheet. */
  const envId = `sr_${"2".repeat(32)}`;
  const goals = {
    save: [{ width: 320, height: 312 }, { width: 360, height: 352 }, { width: 390, height: 365 }],
    details: [{ width: 320, height: 568 }, { width: 360, height: 640 }, { width: 390, height: 664 }],
  } as const;
  /* Two frames and a scroll offset that holds across them: a finger lifted at rest leaves no fling behind. */
  const settled = (page: Page) => page.evaluate(async () => {
    const offsets = () => [...document.querySelectorAll("*")].map(node => node.scrollTop).join();
    for (let last = "", now = offsets(); last !== now; now = offsets()) {
      last = now;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  });
  /* A finger on `root`, whose `scroller` holds the «Needs you» list. */
  const finger = async (context: BrowserContext, page: Page, root: Locator, scroller: string, tag: string) => {
    const cdp = await context.newCDPSession(page);
    const touch = async (x: number, from: number, to: number) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from }] });
      for (let step = 1; step <= 10; step++) {
        await Bun.sleep(16);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: from + ((to - from) * step) / 10 }] });
      }
      await Bun.sleep(120);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await settled(page);
    };
    /* The target inside what the scroller shows: whole when no edge cuts it, tappable when every point of it
       answers a hit test with itself. A `line` target is read by the last line of its text. */
    const read = (selector: string, line = false) => root.evaluate((element, wanted) => {
      const body = element.querySelector(wanted.scroller)!;
      const view = body.getBoundingClientRect();
      const top = Math.max(view.top, 0), bottom = Math.min(view.bottom, innerHeight);
      /* The next drag starts on the card or folded card that shows most of itself. */
      const [card] = [...element.querySelectorAll("[data-decision-list] > *")].map(node => {
        const box = node.getBoundingClientRect();
        return { x: (box.left + box.right) / 2, top: Math.max(top, box.top), bottom: Math.min(bottom, box.bottom) };
      }).sort((a, b) => (b.bottom - b.top) - (a.bottom - a.top));
      const target = element.querySelector(wanted.selector)!;
      let box: { top: number; bottom: number; left: number; right: number } = target.getBoundingClientRect();
      if (wanted.line) {
        const range = document.createRange();
        range.selectNodeContents(target);
        box = [...range.getClientRects()].at(-1)!;
      }
      /* Inside the control's rounded corners, which answer no hit test. */
      const dx = Math.min(8, (box.right - box.left) / 4), dy = Math.min(8, (box.bottom - box.top) / 4);
      const points = [box.left + dx, (box.left + box.right) / 2, box.right - dx].flatMap(x => [box.top + dy, (box.top + box.bottom) / 2, box.bottom - dy].map(y => [x, y] as const));
      return {
        scrolled: Math.round(body.scrollTop),
        whole: box.top >= top - 0.5 && box.bottom <= bottom + 0.5 && box.left >= -0.5 && box.right <= innerWidth + 0.5,
        hit: points.every(([x, y]) => target.contains(document.elementFromPoint(x, y))),
        height: Math.round(box.bottom - box.top), top: box.top, bottom: box.bottom,
        x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2,
        cardX: card!.x, cardTop: card!.top, cardBottom: card!.bottom, viewTop: top, viewBottom: bottom,
      };
    }, { scroller, selector, line });
    const reach = async (what: string, selector: string, line = false) => {
      let reading = await read(selector, line);
      let drags = 0;
      while (!(reading.whole && reading.hit) && drags < 20) {
        expect(reading.cardBottom - reading.cardTop, `a card to start the drag on: ${JSON.stringify(reading)}`).toBeGreaterThan(12);
        /* Toward the target: the finger goes up for what lies below, down after a drag that passed it. */
        const up = reading.top >= reading.viewTop;
        const travel = Math.min(90, 24 + Math.max(0, up ? reading.bottom - reading.viewBottom : reading.viewTop - reading.top));
        const from = up ? reading.cardBottom - 6 : reading.cardTop + 6;
        const before = reading.scrolled;
        await touch(reading.cardX, from, up ? Math.max(reading.viewTop + 4, from - travel) : Math.min(reading.viewBottom - 4, from + travel));
        drags++;
        reading = await read(selector, line);
        if (reading.scrolled === before) break;
      }
      readings.push({ tag, target: what, drags, ...reading });
      expect(reading, `${what} whole and tappable after ${drags} drags`).toMatchObject({ whole: true, hit: true });
      return reading;
    };
    const tap = async (what: string, selector: string) => {
      const { x, y } = await reach(what, selector);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await settled(page);
    };
    return { touch, read, reach, tap };
  };
  try {
    for (const surface of ["decisions", "attention"] as const) for (const goal of ["save", "details"] as const) for (const size of goals[goal]) {
      for (const language of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
        const tag = `${surface}-${size.width}x${size.height}-${language}-${scheme}-${goal}`;
        const { context, page, pageErrors } = await openFixture(browser, `${server.base}?decisions=secrets&lang=${language}`, size, scheme,
          language, "reduce", true, 1, new Date("2026-11-26T18:00:00Z"));
        try {
          if (surface === "decisions") {
            await page.locator("[data-mobile2-seat-open]").click();
            await page.locator('[data-decision-strip="3"]').click();
          } else await page.locator('[data-mobile2-open="attention"]').first().click();
          const sheet = page.locator(`[data-mobile2-sheet="${surface}"]`);
          await sheet.locator("[data-secret-request]").waitFor();
          await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"));
          await settled(page);
          const { reach, tap } = await finger(context, page, sheet, "[data-mobile2-sheet-body]", tag);
          /* Details are read by the last line of their text. */
          const targets = {
            /* The field is read with the eye that stands over its right edge. */
            row: `[data-decision-row="${envId}"]`, field: `[data-secret-request="${envId}"] form > div:first-child`,
            save: `[data-secret-request="${envId}"] [data-secret-save]`, summary: `[data-secret-request="${envId}"] summary`,
            line: `[data-secret-request="${envId}"] [data-secret-details] dl > div:last-child dd`,
          };
          await page.screenshot({ path: path.join(out, `${tag}-1-open.png`) });
          await tap("row", targets.row);
          await sheet.locator(`[data-secret-request="${envId}"]`).waitFor();
          if (goal === "save") {
            await tap("field", targets.field);
            await page.keyboard.type("demo-value-only");
            await settled(page);
            expect((await reach("save", targets.save)).height).toBeGreaterThanOrEqual(44);
            expect(await sheet.locator(targets.save).isEnabled()).toBe(true);
          } else {
            await tap("summary", targets.summary);
            await sheet.locator("[data-secret-details][open]").waitFor();
            await reach("line", targets.line, true);
          }
          await page.screenshot({ path: path.join(out, `${tag}-2-dragged.png`) });
          expect(pageErrors).toEqual([]);
        } catch (error) {
          await page.screenshot({ path: path.join(out, `${tag}-failed.png`) }).catch(() => {});
          failures.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      }
    }
    const legatus = fs.mkdtempSync(path.join(bundle, "legatus-"));
    const screens = await serveEvidenceFixture(legatus, "src/components/attention/needsYouPanel.fixture.tsx");
    const needs = (language: string) => `${screens.base}?lang=${language}&legatus=normal&scenario=forms&forms=2`;
    const legatusList = "[data-legatus-column] [data-decision-list]";
    try {
      for (const size of [{ width: 320, height: 568 }, { width: 390, height: 365 }, { width: 390, height: 664 }]) {
        for (const language of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
          const tag = `legatus-${size.width}x${size.height}-${language}-${scheme}`;
          const { context, page, pageErrors } = await openFixture(browser, needs(language), size, scheme, language, "reduce", true);
          try {
            await page.locator('[data-mobile2-open="projects"]').click();
            await page.locator("[data-mobile2-legatus]").click();
            const answer = '[data-legatus-screen] [data-decision-card="open"] [data-decision-send]';
            await page.locator(answer).waitFor();
            await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"));
            await settled(page);
            const { touch, read, reach } = await finger(context, page, page.locator("body"), "[data-legatus-screen]", tag);
            await page.screenshot({ path: path.join(out, `${tag}-1-open.png`) });
            /* The shortest screen opens with Legatus's own card alone: a finger on it first brings a card up. */
            let first = await read(answer);
            for (let drags = 0; drags < 6 && first.cardBottom - first.cardTop <= 40; drags++) {
              await touch(first.viewBottom / 2, first.viewBottom - 12, first.viewBottom - 102);
              first = await read(answer);
            }
            expect((await reach("answer", answer)).height).toBeGreaterThanOrEqual(44);
            expect(await page.locator(answer).isEnabled()).toBe(true);
            await page.screenshot({ path: path.join(out, `${tag}-2-dragged.png`) });
            expect(pageErrors).toEqual([]);
          } catch (error) {
            await page.screenshot({ path: path.join(out, `${tag}-failed.png`) }).catch(() => {});
            failures.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`);
          } finally { await context.close(); }
        }
      }
      /* The desktop Legatus list scrolls itself and keeps containment. */
      for (const language of ["en", "uk"] as const) {
        const { context, page } = await openFixture(browser, needs(language), { width: 1440, height: 900 }, "light", language, "reduce");
        try {
          const list = page.locator(legatusList);
          await page.locator("[data-attention-count]").first().waitFor();
          if (!await list.isVisible()) await page.locator("[data-attention-count]").first().click();
          await list.waitFor();
          expect(await list.evaluate(node => getComputedStyle(node).overscrollBehaviorY)).toBe("contain");
        } catch (error) {
          await page.screenshot({ path: path.join(out, `legatus-desktop-${language}-failed.png`) }).catch(() => {});
          failures.push(`desktop legatus ${language}: ${error instanceof Error ? error.message : String(error)}`);
        } finally { await context.close(); }
      }
    } finally { screens.stop(); }
    /* The desktop column's list scrolls itself, so it keeps containment too. */
    const desktop = await openFixture(browser, `${server.base}?decisions=secrets&lang=en`, { width: 1440, height: 900 }, "light",
      "en", "reduce", false, 1, new Date("2026-11-26T18:00:00Z"));
    try {
      const { page } = desktop;
      const seat = page.locator("[data-kanban-seat]");
      await seat.waitFor();
      for (let index = 0; index < 3 && await page.locator("[data-attention-toast-dismiss]").count(); index++) {
        await page.locator("[data-attention-toast-dismiss]").first().click();
      }
      if (await seat.getAttribute("data-collapsed") === "1") await seat.locator("[data-seat-collapse]").click();
      await page.locator('[data-decision-strip="3"], [data-decision-tab-count="3"]').first().waitFor();
      const strip = page.locator('[data-decision-strip="3"]');
      if (!await strip.isVisible()) await page.locator('[data-report-log-toggle="open"]').click();
      await strip.click();
      const list = page.locator('[data-decision-column="decisions"] [data-decision-list]');
      await list.waitFor();
      expect(await list.evaluate(node => getComputedStyle(node).overscrollBehaviorY)).toBe("contain");
    } catch (error) {
      await desktop.page.screenshot({ path: path.join(out, "desktop-column-failed.png") }).catch(() => {});
      failures.push(`desktop column: ${error instanceof Error ? error.message : String(error)}`);
    } finally { await desktop.context.close(); }
    fs.writeFileSync(path.join(out, "drag-readings.json"), JSON.stringify(readings, null, 2) + "\n");
    expect(failures, failures.join("\n")).toEqual([]);
    return readings.length;
  } finally {
    server.stop();
    fs.rmSync(bundle, { recursive: true, force: true });
  }
}

/** Finished-frame lifetime, shared by the existing board and phone drivers.
 * Serve the real state copy after deleting this case's capture directory. */
export async function captureDoneFrames(browser: Browser, phone: boolean) {
  const { preserveDoneFrame } = await import("@/lib/done/media");
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const { GET } = await import("@/app/api/image/route");
  const { NextRequest } = await import("next/server");
  const sharp = (await import("sharp")).default;
  const out = path.resolve(".artifacts/done-frames",phone ? "phone" : "desktop");
  fs.mkdirSync(out,{recursive:true});
  const lane = fs.mkdtempSync(path.join(process.env.HOME!,"done-render-lane-"));
  const source = path.join(lane,"result.png");
  const raster = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="720" height="460"><rect width="720" height="460" fill="#1b2332"/><rect x="40" y="45" width="640" height="110" rx="12" fill="#314660"/><text x="65" y="112" fill="#ffffff" font-family="sans-serif" font-size="34">Saved result</text><rect x="40" y="190" width="640" height="210" rx="12" fill="#243649"/></svg>')).png().toBuffer();
  fs.writeFileSync(source,raster);
  let server: Awaited<ReturnType<typeof serveEvidenceFixture>> | undefined;
  const readings: unknown[] = [], failures: string[] = [];
  try {
    const saved = await preserveDoneFrame(`task:rendered-${phone ? "phone" : "desktop"}`,{src:`/api/artifact?${new URLSearchParams({path:source})}`,caption:"Saved result"},copyDoneFrameSource,Date.parse("2026-10-18T08:00:00Z"));
    if (saved.unavailable) throw new Error("fixture state copy failed");
    fs.rmSync(lane,{recursive:true,force:true});
    server = await serveEvidenceFixture(out,"src/components/attention/needsYouPanel.fixture.tsx",{
      "/api/image":(request: Request)=>GET(new NextRequest(request)),
    });
    for (const width of phone ? [390] : [800,1440]) for (const lang of ["en","uk"] as const) for (const theme of ["light","dark"] as const) for (const state of ["retained","missing","error"] as const) {
      const name = `${width}-${lang}-${theme}-${state}`;
      /* «Готово» lives above the orchestrator's report log (docs/design/legatus/build-plan.md, slice 1). */
      const { page,context,pageErrors } = await openFixture(browser,`${server.base}?${new URLSearchParams({lang,done:"1",...(phone ? {} : {seat:"beside"}),doneframes:state,"done-frame-src":saved.src})}`,{width,height:phone?844:900},theme,lang,"reduce",phone);
      try {
        if (phone) {
          await page.locator("[data-mobile2-seat-open]").click({timeout:20_000});
          await page.locator('[data-mobile2-open="reports"]').click({timeout:10_000});
        } else {
          const toggle = page.locator("[data-report-log-toggle]").first();
          await toggle.waitFor({timeout:15_000});
          if (await toggle.getAttribute("data-report-log-toggle") === "closed") await toggle.click();
        }
        const section = page.locator(`[data-report-log] [data-done-section="${phone ? "phone" : "desktop"}"][data-done-place="reports"]`);
        await section.waitFor();
        if (state === "retained") {
          await page.waitForFunction(()=>{const image=document.querySelector<HTMLImageElement>("[data-done-thumb] img");return Boolean(image?.complete && image.naturalWidth);});
          const loaded=await section.locator("[data-done-thumb] img").evaluate((image)=>({width:(image as HTMLImageElement).naturalWidth,src:image.getAttribute("src")}));
          if (loaded.width !== 720 || !loaded.src?.startsWith("/api/image?done=")) failures.push(`${name}: retained copy did not load`);
          await section.scrollIntoViewIfNeeded();
          await page.screenshot({path:path.join(out,`${name}.png`)});
          await section.locator("[data-done-thumb]").click();
          const dialog=page.locator('[role="dialog"][aria-modal="true"]:not([data-mobile2-sheet])'); await dialog.waitFor();
          if (await dialog.locator("[data-lightbox-compare-side]").count() !== 2) failures.push(`${name}: pair did not open`);
          await page.screenshot({path:path.join(out,`${name}-viewer.png`)});
          await page.keyboard.press("Escape");
          readings.push({name,loaded,sourceRemoved:!fs.existsSync(source),viewer:true});
        } else {
          const missing=section.locator("[data-done-frame-missing]"); await missing.waitFor(); await missing.scrollIntoViewIfNeeded();
          const expected=lang==="uk" ? "Кадри не збереглися" : "Frames were not retained";
          if ((await missing.innerText()).trim()!==expected || await section.locator("[data-done-thumb] img").count()) failures.push(`${name}: missing-frame state is wrong`);
          const text=await missing.evaluate(element=>{
            const box=element.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(element);
            return {whole:[...range.getClientRects()].every(r=>r.left>=box.left && r.right<=box.right && r.top>=box.top && r.bottom<=box.bottom && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight),label:element.textContent};
          });
          if (!text.whole) failures.push(`${name}: missing-frame text clipped`);
          await page.screenshot({path:path.join(out,`${name}.png`)});
          readings.push({name,...text});
        }
        if(pageErrors.length) failures.push(`${name}: ${pageErrors.join(", ")}`);
      } finally {await context.close();}
    }
  } finally {server?.stop();fs.rmSync(lane,{recursive:true,force:true});}
  const evidence=path.resolve("evidence/done-frames");fs.mkdirSync(evidence,{recursive:true});
  fs.writeFileSync(path.join(evidence,phone ? "phone.json" : "desktop.json"),JSON.stringify({driver:phone ? "src/components/mobile/issue1671Evidence.browser.test.tsx" : "src/components/kanban/kanbanBoard.browser.test.tsx",readings,failures},null,2)+"\n");
  return failures;
}

type WorkersRowReading = { titleSize: number; titleWeight: number; titleColor: string; titleX: number; stateWeight: number; stateColor: string;
  inputWeight: number; inputAlign: string; inputX: number; inputY: number; inputH: number; stateRight: number; stateTop: number; stateBottom: number };

/** Worker-limit frames shared by the board and phone drivers. The fixture
    serves invented counts and the frame's own operator language. */
export async function captureWorkerLimitFrames(browser: Browser, base: string, out: string, phone: boolean) {
  const readings: unknown[] = [];
  const failures: string[] = [];
  async function frame(page: Page, selector: string, name: string, budget?: number, expectedHostWidth?: number) {
    const target = page.locator(selector).first();
    await target.waitFor();
    await target.scrollIntoViewIfNeeded();
    const measurement = await target.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const clipped: string[] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent?.trim() || !node.parentElement) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        const text = range.getBoundingClientRect(); const parent = node.parentElement.getBoundingClientRect();
        if (!text.width || !text.height) continue;
        if (text.left < parent.left - 1 || text.right > parent.right + 1 || text.top < parent.top - 1 || text.bottom > parent.bottom + 1) clipped.push(node.textContent.trim());
      }
      const input = element.querySelector("input");
      const dot = element.querySelector("[data-worker-limit-own]")?.getBoundingClientRect();
      const overlappingText: { text: string; rect: number[] }[] = [];
      if (element.matches("[data-worker-limit-popover]")) {
        const scroller = document.querySelector<HTMLElement>("[data-kanban-seat].side [data-log-feed-scroller]");
        if (scroller) {
          const scroll = scroller.getBoundingClientRect();
          const readable = { left: scroll.left, right: scroll.right, top: scroll.top + 8, bottom: scroll.bottom - 8 };
          const popup = box;
          const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
          let textNode: Node | null;
          while ((textNode = walker.nextNode())) {
            if (!textNode.textContent?.trim() || !textNode.parentElement) continue;
            let visible = true;
            for (let parent: HTMLElement | null = textNode.parentElement; parent && parent !== scroller; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) { visible = false; break; }
            }
            if (!visible) continue;
            const range = document.createRange(); range.selectNodeContents(textNode);
            for (const rect of range.getClientRects()) if (rect.right > popup.left && rect.left < popup.right
              && rect.bottom > popup.top && rect.top < popup.bottom
              && rect.bottom > readable.top && rect.top < readable.bottom
              && rect.right > readable.left && rect.left < readable.right) {
              overlappingText.push({ text: textNode.textContent.trim(), rect: [rect.left, rect.top, rect.right, rect.bottom] });
            }
          }
        }
      }
      let left = 0, right = innerWidth, top = 0, bottom = innerHeight;
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor); const rect = ancestor.getBoundingClientRect();
        if (/hidden|clip|auto|scroll/.test(style.overflowX)) { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
        if (/hidden|clip|auto|scroll/.test(style.overflowY)) { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
      }
      const titleEl = element.querySelector("[data-worker-limit-title]"), stateEl = element.querySelector("[data-worker-limit-state]");
      const row = titleEl && stateEl && input ? (() => {
        const title = getComputedStyle(titleEl), state = getComputedStyle(stateEl), field = getComputedStyle(input);
        const stateBox = stateEl.getBoundingClientRect(), inputBox = input.getBoundingClientRect();
        return { titleSize: parseFloat(title.fontSize), titleWeight: Number(title.fontWeight), titleColor: title.color,
          titleX: titleEl.getBoundingClientRect().left - box.left, stateWeight: Number(state.fontWeight), stateColor: state.color,
          inputWeight: Number(field.fontWeight), inputAlign: field.textAlign, inputX: inputBox.left, inputY: inputBox.top, inputH: inputBox.height,
          stateRight: stateBox.right, stateTop: stateBox.top, stateBottom: stateBox.bottom };
      })() : null;
      return { rect: [box.x, box.y, box.width, box.height], clipped, clippedControl: box.left < left - .5 || box.right > right + .5 || box.top < top - .5 || box.bottom > bottom + .5, overlappingText, inputWidth: input?.getBoundingClientRect().width ?? null, row, dot: dot ? [dot.width, dot.height] : null, text: element.textContent, overflow: document.documentElement.scrollWidth > innerWidth };
    });
    const dock = page.locator("[data-kanban-seat].side").first();
    const picture = expectedHostWidth !== undefined && selector.includes("popover")
      ? target
      : expectedHostWidth !== undefined
        ? dock
      : selector === "[data-worker-limit-chip]" ? page.locator(phone ? "[data-mobile2-sheet='seat']" : "[data-orchestrator-incumbent]").first() : target;
    const hostRect = expectedHostWidth !== undefined
      ? await dock.boundingBox()
      : await picture.boundingBox();
    readings.push({ name, ...measurement, frameRect: hostRect });
    if (measurement.clipped.length) failures.push(`${name}: clipped labels ${measurement.clipped.join(" | ")}`);
    if (measurement.overflow) failures.push(`${name}: horizontal page overflow`);
    if (measurement.clippedControl) failures.push(`${name}: control is sliced by its visible band`);
    if (measurement.overlappingText.length) failures.push(`${name}: popover overlaps transcript text ${measurement.overlappingText.map(item => item.text).join(" | ")}`);
    if (budget && measurement.rect[3]! > budget + 1) failures.push(`${name}: height ${measurement.rect[3]} exceeds ${budget}`);
    if (expectedHostWidth !== undefined && Math.abs((hostRect?.width ?? 0) - expectedHostWidth) > 1) failures.push(`${name}: dock width ${hostRect?.width ?? "missing"} does not match ${expectedHostWidth}px`);
    if (selector === "[data-header-menu-workers]") {
      if (Math.abs((measurement.inputWidth ?? 0) - 48) > .5) failures.push(`${name}: wrong field width ${measurement.inputWidth}`);
      const row = measurement.row as WorkersRowReading | null;
      /* The Settings window's row recipe: no icon, a 13 px title at the rows' inset, the muted line in the body weight. */
      const want = phone ? { title: 13, titleX: 16, stateWeight: 400 } : { title: 13, titleX: 20, stateWeight: 400 };
      if (!row) failures.push(`${name}: row geometry missing`);
      else {
        if (Math.abs(row.titleSize - want.title) > .5 || row.titleWeight !== 600) failures.push(`${name}: title ${row.titleSize}px/${row.titleWeight}`);
        if (Math.abs(row.titleX - want.titleX) > .5) failures.push(`${name}: label x ${row.titleX}, siblings ${want.titleX}`);
        if (row.stateWeight !== want.stateWeight || row.stateColor === row.titleColor) failures.push(`${name}: state line ${row.stateWeight}/${row.stateColor} is not the muted sibling word`);
        if (row.inputWeight !== 400 || row.inputAlign !== "center") failures.push(`${name}: field number weight ${row.inputWeight}, align ${row.inputAlign}`);
        if (row.inputX < row.stateRight - .5 && row.inputY < row.stateBottom - .5 && row.inputY + row.inputH > row.stateTop + .5) failures.push(`${name}: field overlaps the state line`);
      }
    }
    if (selector.includes("popover")) {
      const viewport = page.viewportSize()!;
      const [x, y, w, h] = measurement.rect as [number, number, number, number];
      if (x < 8 - .5 || x + w > viewport.width - 8 + .5 || y < 8 - .5 || y + h > viewport.height - 8 + .5) failures.push(`${name}: popover leaves viewport margins`);
      if (Math.abs(w - 256) > 1) failures.push(`${name}: popover width ${w}`);
    }
    await picture.screenshot({ path: path.join(out, `${name}.png`) });
    return measurement;
  }
  for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const scene of ["machine", "own", "over"] as const) {
    const name = `${phone ? 390 : 1440}-${lang}-${theme}-${scene}`;
    const { page, context, pageErrors } = await openFixture(browser, `${base}?scenario=seat-head&workers=${scene}&lang=${lang}`, { width: phone ? 390 : 1440, height: phone ? 844 : 900 }, theme, lang, "reduce", phone);
    let step = "initial render";
    try {
      await page.waitForTimeout(350);
      await page.evaluate(() => { for (const button of document.querySelectorAll<HTMLElement>("[data-attention-toast] button")) button.click(); });
      if (phone) { step = "open phone seat"; await page.locator("[data-mobile2-open=seat]").first().click(); }
      const chip = page.locator("[data-worker-limit-chip]").first(); await chip.waitFor();
      const closed = await frame(page, "[data-worker-limit-chip]", `${name}-closed`, phone ? 44 : undefined);
      if (phone && Math.abs(closed.rect[3]! - 44) > .5) failures.push(`${name}: phone row is not 44 px`);
      if ((scene === "machine") !== (closed.dot === null)) failures.push(`${name}: wrong override dot`);
      if (closed.dot && (closed.dot[0] !== 4 || closed.dot[1] !== 4)) failures.push(`${name}: dot is not 4 px`);
      const warning = await chip.evaluate(element => element.classList.contains("text-warning"));
      if (warning !== (scene === "over")) failures.push(`${name}: wrong warning tone`);
      step = "open worker-limit popover";
      await chip.click();
      await frame(page, "[data-worker-limit-popover]", `${name}-popover`);
      if (scene === "own") {
        const field = page.locator('[data-worker-limit-input="project"]');
        const value = Number(await field.inputValue());
        await field.fill(String(value));
        await field.press("Enter");
        const project = await chip.getAttribute("data-worker-limit-chip");
        await page.waitForFunction(({ project, value }) => {
          const body = JSON.parse(document.documentElement.dataset.workerConfirmation ?? "{}");
          return body.project === project && body.value === value;
        }, { project, value });
      } else await page.keyboard.press("Escape");
      await page.locator("[data-worker-limit-popover]").waitFor({ state: "detached" });
      if (!phone && scene === "machine") {
        // Exercise the production side dock, whose width owns the incumbent
        // header's flex budget. Styling the header itself leaves its flex slot
        // at the board width and does not test the dock's minimum width.
        const seat = page.locator("[data-kanban-seat]").first();
        await seat.locator("[data-seat-placement]").waitFor({ state: "visible" });
        step = "switch seat to dock";
        await seat.locator("[data-seat-placement]").click({ force: true });
        await seat.evaluate(element => (element as HTMLElement).style.setProperty("--seat-w", "360px"));
        await page.waitForFunction(() => {
          const dock = document.querySelector<HTMLElement>("[data-kanban-seat].side");
          return dock && Math.abs(dock.getBoundingClientRect().width - 360) <= 1;
        });
        const dockChip = seat.locator("[data-worker-limit-chip]").first();
        await frame(page, "[data-worker-limit-chip]", `${name}-floor360`, undefined, 360);
        step = "open dock worker-limit popover";
        await dockChip.click();
        await frame(page, "[data-worker-limit-popover]", `${name}-floor360-popover`, undefined, 360);
        await page.keyboard.press("Escape");
      }
      if (phone) {
        // Escape closes the seat's layer before opening the board menu.
        await page.keyboard.press("Escape");
        await page.locator('[data-mobile2-open="menu"]').first().click();
        await page.locator('[data-mobile2-menu-row="settings"]').click();
      } else {
        await page.locator("[data-rail-menu]").first().click();
        await page.locator("[data-rail-menu-settings]").click();
      }
      await page.locator('[data-settings-section-row="roles"]').click();
      await page.locator("[data-header-menu-workers] input").waitFor();
      await frame(page, "[data-header-menu-workers]", `${name}-settings-row`);
      await frame(page, phone ? "[data-mobile2-sheet='settings']" : "[data-settings-window]", `${name}-settings`);
      if (scene === "own") {
        const field = page.locator('[data-worker-limit-input="machine"]');
        const value = Number(await field.inputValue());
        await field.fill(String(value));
        await field.press("Enter");
        await page.waitForFunction(value => {
          const body = JSON.parse(document.documentElement.dataset.workerConfirmation ?? "{}");
          return body.project === undefined && body.value === value;
        }, value);
      }
      if (scene === "machine") {
        /* The installation's Legatus switch under the worker limit (docs/design/legatus/build-plan.md, slice 9):
           off until turned on, its state first in words, its label on the sibling rows' inset, a whole phone target. */
        step = "Legatus switch";
        const row = page.locator('[data-legatus-setting="settings"]');
        await row.locator('[role="switch"]:not([disabled])').waitFor();
        const legatus = async (state: "off" | "on") => {
          const reading = await row.evaluate((element) => {
            const label = element.querySelector("[data-settings-line]")!.getBoundingClientRect();
            const sibling = document.querySelector("[data-worker-limit-title]")!.getBoundingClientRect();
            const control = element.querySelector('[role="switch"]')!.getBoundingClientRect();
            return { labelX: label.left, siblingX: sibling.left, switchW: control.width, switchH: control.height,
              checked: element.querySelector('[role="switch"]')!.getAttribute("aria-checked"), text: element.textContent ?? "" };
          });
          readings.push({ name: `${name}-legatus-${state}`, ...reading });
          if (reading.checked !== String(state === "on")) failures.push(`${name}: Legatus switch reads ${reading.checked}, wanted ${state}`);
          if (!reading.text.startsWith(translate(lang, "settings.legatus.label") + translate(lang, state === "on" ? "settings.legatus.on" : "settings.legatus.off"))) failures.push(`${name}: Legatus row reads ${reading.text}`);
          if (Math.abs(reading.labelX - reading.siblingX) > .5) failures.push(`${name}: Legatus label x ${reading.labelX}, sibling ${reading.siblingX}`);
          if (phone && (reading.switchW < 44 || reading.switchH < 44)) failures.push(`${name}: Legatus switch target ${reading.switchW}x${reading.switchH}`);
          await frame(page, '[data-legatus-setting="settings"]', `${name}-legatus-${state}`);
        };
        await legatus("off");
        await row.locator('[role="switch"]').click();
        await page.locator('[data-legatus-setting="settings"][data-legatus-enabled="true"] [role="switch"]:not([disabled])').waitFor();
        await row.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)));
        await legatus("on");
        await frame(page, phone ? "[data-mobile2-sheet='settings']" : "[data-settings-window]", `${name}-settings-legatus-on`);
        await page.locator(phone ? "[data-settings-back]" : '[data-settings-section-row="general"]').click();
        await row.waitFor({ state: "detached" });
        await page.evaluate(() => document.documentElement.setAttribute("data-fail-legatus-reads", ""));
        await page.locator('[data-settings-section-row="roles"]').click();
        const unread = row.getByRole("alert");
        await unread.waitFor();
        const unavailable = await row.innerText();
        const retry = row.getByRole("button", { name: translate(lang, "settings.privacy.retry"), exact: true });
        if (unavailable.includes(translate(lang, "settings.legatus.off")) || unavailable.includes(translate(lang, "settings.legatus.on"))
          || await row.getByRole("switch").count() || await unread.innerText() !== translate(lang, "settings.legatus.unread")) {
          failures.push(`${name}: unavailable Legatus setting reads ${unavailable}`);
        }
        if (phone && (await retry.boundingBox())!.height < 44) failures.push(`${name}: Legatus retry target is under 44px`);
        await frame(page, '[data-legatus-setting="settings"]', `${name}-legatus-unavailable`);
        await page.evaluate(() => document.documentElement.removeAttribute("data-fail-legatus-reads"));
        await retry.click();
        await row.locator('[role="switch"][aria-checked="true"]:not([disabled])').waitFor();
      }
      if (!phone && scene === "machine") {
        await page.keyboard.press("Escape");
        await page.locator("[data-rail-overview]").click();
        await page.locator("[data-rail-menu]").first().click();
        await page.locator("[data-rail-menu-settings]").click();
        await page.locator('[data-settings-section-row="roles"]').click();
        await page.locator("[data-header-menu-workers] input").waitFor();
        await frame(page, "[data-header-menu-workers]", `${name}-overview`);
      }
      if (phone && scene === "machine") {
        await page.keyboard.press("Escape");
        await page.locator("[data-mobile2-open='projects']").first().click();
        await page.locator("[data-mobile2-project='__overview__']").click();
        await page.locator("[data-mobile2-open='menu']").first().click();
        await page.locator("[data-mobile2-menu-row='settings']").click();
        await page.locator('[data-settings-section-row="roles"]').click();
        await page.locator("[data-header-menu-workers] input").waitFor();
        const overview = await frame(page, "[data-header-menu-workers]", `${name}-overview`);
        if (overview.text?.includes(lang === "en" ? " here" : " тут")) failures.push(`${name}: overview names a project's running count`);
      }
      if (pageErrors.length) failures.push(`${name}: ${pageErrors.join(" | ")}`);
    } catch (error) { failures.push(`${name}: ${step}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
    finally { await context.close(); }
  }
  return { readings, failures };
}

/** Waits until an opened `<details>` shows all of its content. The board's
 * sections ease their content open from no height under `overflow: clip`, so
 * a control near the end is clipped for a moment; a click there lands on the
 * card behind it. */
export async function waitForSectionOpen(page: Page, selector: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction((target) => {
    const details = document.querySelector<HTMLDetailsElement>(target);
    if (!details?.open) return false;
    const last = details.lastElementChild;
    return !last || last.getBoundingClientRect().bottom <= details.getBoundingClientRect().bottom + 0.5;
  }, selector, { timeout, polling: "raf" });
}

/** Shared fast-speech case for the existing phone and desktop drivers. The
 * provider is stubbed; the client and production route remain in the path. */
export async function captureFastTtsHeaders(browser: Browser, mobile: boolean): Promise<void> {
  const { expect } = await import("bun:test");
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/tts/route");
  const os = await import("node:os");
  const out = path.join(os.homedir(), "Pictures/delegatus-review/fast-tts");
  fs.mkdirSync(out, { recursive: true });
  const originalFetch = globalThis.fetch;
  const names = ["LLV_TTS_BACKEND", "SONIOX_API_KEY"];
  const prior = names.map((name) => process.env[name]);
  process.env[names[0]!] = "soniox"; process.env[names[1]!] = "fixture-key";
  let clockMode = false;
  let refuseNext = false;
  const providerTexts: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    if (!String(_input).startsWith("https://tts-rt.soniox.com/")) return originalFetch(_input, init);
    if (refuseNext) { refuseNext = false; return new Response(null, { status: 401 }); }
    if (clockMode) providerTexts.push(JSON.parse(String(init?.body)).text);
    const bytes = new Uint8Array(24000 * 2 * (clockMode ? 2.4 : 6));
    const view = new DataView(bytes.buffer);
    for (let sample = 0; sample < bytes.length / 2; sample++) view.setInt16(sample * 2, clockMode ? providerTexts.length * 5000 : Math.round(Math.sin(sample * 2 * Math.PI * 440 / 24000) * 8000), true);
    let timer: ReturnType<typeof setTimeout>;
    return new Response(new ReadableStream({ start(c) { timer = setTimeout(() => { c.enqueue(bytes); c.close(); }, 600); }, cancel() { clearTimeout(timer); } }), { headers: { "content-type": "audio/pcm" } });
  }) as typeof fetch;
  const info = { backend: "soniox", lockedByEnv: false, options: [{ id: "soniox", available: true, keyPath: "$CONFIG/soniox-api-key", model: "tts-rt-v2", voice: "Adrian", language: "en", cap: 4000 }] };
  const server = await serveEvidenceFixture(path.resolve(".artifacts/fast-tts", mobile ? "phone" : "desktop"), mobile ? "src/components/mobile/issue1671Evidence.fixture.tsx" : undefined, {
    "/api/tts/backend": info,
    "/api/tts": (request: Request) => POST(new NextRequest(request)),
  });
  const readings = [];
  try {
    for (const scheme of ["light", "dark"] as const) {
      const width = mobile ? 390 : 1440;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?${mobile ? "fast-tts=1&runtime=structured#c=conversation_running" : "scenario=fast-tts#c=conversation_export-impl"}`, { width, height: mobile ? 844 : 900 }, scheme, "en", "reduce", mobile);
      try {
        /* The phone reads aloud from the control beside the message (its header carries none). */
        const control = page.locator(mobile ? '[data-tts-message] [data-tts-trigger]' : '[data-kanban-reader="conversation_export-impl"] [data-tts-header]').last();
        const phase = mobile ? '[data-tts-message] [data-tts-trigger]' : '[data-tts-header]';
        await control.waitFor({ timeout: 20000 });
        await page.waitForFunction((selector) => !!document.querySelector(`${selector}:enabled`), phase);
        const prefix = `${mobile ? "phone" : "desktop"}-${width}-${scheme}`;
        const measure = async () => control.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const header = node.closest("header, .conv-head, [data-orchestrator-incumbent]") ?? document.querySelector("[data-mobile2-bar]");
          const title = header?.querySelector("[data-mobile2-chat-title], [data-pane-title-override], .ch-title");
          const titleRect = title?.getBoundingClientRect();
          return { x: rect.x, right: rect.right, width: rect.width, height: rect.height, barHeight: header?.getBoundingClientRect().height ?? 0,
            titleOverlap: !!titleRect && rect.left < titleRect.right && rect.right > titleRect.left && rect.top < titleRect.bottom && rect.bottom > titleRect.top };
        });
        const idle = await measure();
        expect(idle.width).toBeGreaterThan(0); expect(idle.right).toBeLessThanOrEqual(width); expect(idle.titleOverlap).toBe(false);
        if (mobile) {
          expect(idle.width).toBe(44); expect(idle.height).toBe(44);
          expect(await page.locator('[data-mobile2-bar] [data-tts-trigger], [data-mobile2-bar] [data-tts-header]').count()).toBe(0);
          expect((await page.locator('[data-mobile2-bar]').boundingBox())!.height).toBe(52);
        }
        await page.screenshot({ path: path.join(out, `${prefix}-idle.png`) });
        await control.click();
        await page.waitForFunction((selector) => document.querySelector(`${selector}[data-tts-phase="loading"]`), phase);
        await page.screenshot({ path: path.join(out, `${prefix}-loading.png`) });
        expect(await control.getAttribute("aria-busy")).toBe("true");
        await page.waitForFunction((selector) => document.querySelector(`${selector}[data-tts-phase="playing"]`), phase);
        await page.screenshot({ path: path.join(out, `${prefix}-playing.png`) });
        expect((await measure()).barHeight).toBe(idle.barHeight);
        await control.click(); expect(await control.getAttribute("data-tts-phase")).toBe("idle");
        if (!mobile) {
          // The row and header use the same session and stop surface.
          const row = page.locator('[data-kanban-reader="conversation_export-impl"] [data-log-feed-scroller] [data-tts-trigger]').first();
          await row.click(); await page.waitForFunction(() => document.querySelector('[data-tts-header][data-tts-phase="playing"]'));
          await control.click(); expect(await row.getAttribute("data-tts-phase")).toBe("idle");
        }
        if (!mobile) {
          /* The link opened the conversation in the agent window, where its header plays. */
          await control.click(); await page.waitForFunction(() => document.querySelector('[data-tts-header][data-tts-phase="playing"]'));
          const inWindow = page.locator('[data-agent-window] [data-kanban-reader="conversation_export-impl"] [data-tts-header]');
          expect(await inWindow.getAttribute("data-tts-phase")).toBe("playing");
          await page.screenshot({ path: path.join(out, `${prefix}-agent-window-playing.png`) });
          /* The seat lies under the window's scrim: the window closes first, and its pill brings it back after. */
          await inWindow.click(); await page.keyboard.press("Escape");
          await page.waitForFunction(() => !document.querySelector("[data-agent-window]"));
          const incumbent = page.locator('[data-orchestrator-incumbent]');
          await incumbent.scrollIntoViewIfNeeded();
          const seat = incumbent.locator('[data-tts-header]'); await seat.waitFor();
          await page.waitForFunction(() => document.querySelector('[data-orchestrator-incumbent] [data-tts-header]:enabled'));
          const seatRect = await seat.boundingBox(); expect(seatRect!.width).toBeGreaterThan(0);
          await page.screenshot({ path: path.join(out, `${prefix}-orchestrator.png`) });
          await page.locator("[data-open-agents-pill]").click();
          await page.waitForSelector('[data-agent-window] [data-kanban-reader="conversation_export-impl"] [data-tts-header]:enabled');
        }
        // Loading is stoppable even on a cache hit, and a permanent provider
        // refusal returns the header to idle with a dismissible alert.
        await control.click(); await control.click();
        expect(await control.getAttribute("data-tts-phase")).toBe("idle");
        refuseNext = true; await control.click();
        await page.locator('[data-tts-alert]').first().waitFor({ timeout: 5000 });
        await page.screenshot({ path: path.join(out, `${prefix}-error.png`) });
        expect(await control.getAttribute("data-tts-phase")).toBe("idle"); await page.keyboard.press("Escape");
        expect(pageErrors).toEqual([]);
        readings.push({ viewport: width, scheme, idle, sharedStop: true, pageErrors });
      } finally { await context.close(); }
    }
    /* The narrow orchestrator dock stood beside the desktop's Conversations view. The Board is the one desktop
       view now and its seat is where the orchestrator's header control is, so a project with conversations has
       no dock to measure; the frames above cover the control on the Board. */
    if (mobile) {
      const { context, page } = await openFixture(browser, `${server.base}?fast-tts=1&seatnoise=ii&runtime=structured#c=conversation_running`, { width: 390, height: 844 }, "dark", "uk", "reduce", true);
      try {
        await page.locator('[data-tts-message] [data-tts-trigger]:enabled').last().waitFor();
        /* The seat's report button stays on the bar next to the attention badge, and the bar carries no speech control. */
        expect(await page.locator('[data-mobile2-bar] [data-mobile2-open="reports"]').count()).toBe(1);
        expect(await page.locator('[data-mobile2-bar] [data-tts-header], [data-mobile2-bar] [data-tts-trigger]').count()).toBe(0);
        const title = await page.locator('[data-mobile2-title]').boundingBox(); expect(title!.width).toBeGreaterThanOrEqual(190);
        await page.screenshot({ path: path.join(out, "phone-390-dark-attention-reports-overflow.png") });
        await page.locator('[data-mobile2-open="menu"]').click();
        expect(await page.locator('[data-mobile2-menu-row="speech"]').count()).toBe(0);
        expect(await page.locator('[data-mobile2-menu-row="reports"]').count()).toBe(1);
        await page.screenshot({ path: path.join(out, "phone-390-dark-reports-menu.png") });
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 375, height: 844 });
        await page.waitForFunction(() => !document.querySelector('[data-mobile2-bar] [data-mobile2-open="attention"]'));
        expect(await page.locator('[data-mobile2-bar] [data-mobile2-open="attention"]').count()).toBe(0);
        expect(await page.locator('[data-mobile2-bar] [data-mobile2-open="reports"]').count()).toBe(1);
        expect((await page.locator('[data-mobile2-title]').boundingBox())!.width).toBeGreaterThanOrEqual(190);
        await page.locator('[data-mobile2-open="menu"]').click();
        expect(await page.locator('[data-mobile2-menu-row="attention"]').count()).toBe(1);
        await page.screenshot({ path: path.join(out, "phone-375-dark-attention-menu.png") });
      } finally { await context.close(); }
    }
    if (mobile) {
      clockMode = true;
      const { context, page } = await openFixture(browser, `${server.base}?fast-tts=1&runtime=structured#c=conversation_running`, { width: 390, height: 844 }, "light", "en", "reduce", true);
      try {
        const control = page.locator('[data-tts-message] [data-tts-trigger]:enabled').last(); await control.waitFor();
        await page.evaluate(async () => {
          const context = new AudioContext({ sampleRate: 24000 });
          const nativeClose = context.close.bind(context);
          const source = `class Capture extends AudioWorkletProcessor { process(inputs, outputs) { const out = outputs[0][0]; const input = inputs[0][0]; if (input) out.set(input); else out.fill(0); this.port.postMessage({ frame: currentFrame, samples: Array.from(out) }); return true; } } registerProcessor("speech-capture", Capture);`;
          const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
          await context.audioWorklet.addModule(url); URL.revokeObjectURL(url);
          const capture = new AudioWorkletNode(context, "speech-capture"); capture.connect(context.destination);
          const chunks: number[][] = [], frames: number[] = []; capture.port.onmessage = (event) => { chunks.push(event.data.samples); frames.push(event.data.frame); };
          const create = context.createBufferSource.bind(context);
          context.createBufferSource = () => {
            const node = create(); const connect = node.connect.bind(node);
            node.connect = ((target: AudioNode) => connect(target === context.destination ? capture : target)) as typeof node.connect;
            return node;
          };
          context.close = async () => undefined;
          window.AudioContext = function () { return context; } as unknown as typeof AudioContext;
          (window as unknown as { capturedSpeech: { chunks: number[][]; frames: number[]; clock: AudioContext; close: () => Promise<void> } }).capturedSpeech = { chunks, frames, clock: context, close: nativeClose };
        });
        await control.click(); await page.waitForFunction(() => document.querySelector('[data-tts-message] [data-tts-trigger][data-tts-phase="playing"]'));
        await page.waitForTimeout(2000);
        await page.evaluate(() => { const until = performance.now() + 500; while (performance.now() < until) { /* stall UI across the queued join */ } });
        await page.waitForFunction(() => document.querySelector('[data-tts-message] [data-tts-trigger][data-tts-phase="idle"]'), undefined, { timeout: 15000 });
        await page.waitForTimeout(50);
        const output = await page.evaluate(() => {
          const evidence = (window as unknown as { capturedSpeech: { chunks: number[][]; clock: AudioContext } }).capturedSpeech;
          const samples = evidence.chunks.flat(); const first = samples.findIndex((sample) => Math.abs(sample) > 0.001);
          const length = 24000 * 2.4; let mismatches = 0;
          for (let index = 0; index < length * 3; index++) if (Math.abs((samples[first + index] ?? 0) - (Math.floor(index / length) + 1) * 5000 / 32768) > 0.00001) mismatches++;
          return { firstSample: first, expectedSamples: length * 3, mismatches, sampleRate: evidence.clock.sampleRate, uiStallMs: 500 };
        });
        expect(output.firstSample).toBeGreaterThanOrEqual(0); expect(output.mismatches).toBe(0);
        expect(providerTexts).toHaveLength(3);
        // Cached replay buys nothing, and Stop removes old samples promptly.
        await page.evaluate(() => { const evidence = (window as unknown as { capturedSpeech: { chunks: number[][]; frames: number[] } }).capturedSpeech; evidence.chunks.length = 0; evidence.frames.length = 0; });
        await control.click(); await page.waitForFunction(() => document.querySelector('[data-tts-message] [data-tts-trigger][data-tts-phase="playing"]'));
        const stopped = await control.evaluate((node) => {
          const evidence = (window as unknown as { capturedSpeech: { clock: AudioContext } }).capturedSpeech;
          (node as HTMLButtonElement).click(); return evidence.clock.currentTime;
        });
        await page.waitForTimeout(100);
        expect(providerTexts).toHaveLength(3);
        const tail = await page.evaluate((stopped) => {
          const evidence = (window as unknown as { capturedSpeech: { chunks: number[][]; frames: number[]; clock: AudioContext } }).capturedSpeech;
          const samples = evidence.chunks.flat(); let lastSoundFrame = -1;
          evidence.chunks.forEach((chunk, index) => chunk.forEach((sample, offset) => { if (Math.abs(sample) > 0.001) lastSoundFrame = evidence.frames[index]! + offset; }));
          return { finalQuantumSilent: samples.slice(-128).every((sample) => sample === 0), samplesBeyondStopClock: Math.max(0, lastSoundFrame - Math.ceil(stopped * evidence.clock.sampleRate)), baseLatency: evidence.clock.baseLatency, outputLatency: evidence.clock.outputLatency };
        }, stopped);
        expect(tail.finalQuantumSilent).toBe(true); expect(tail.samplesBeyondStopClock).toBeLessThanOrEqual(128);
        readings.push({ pcmOutput: output, providerTexts, stopClock: stopped, cachedReplayRequests: 0, ...tail });
        await page.evaluate(() => (window as unknown as { capturedSpeech: { close: () => Promise<void> } }).capturedSpeech.close());
      } finally { await context.close(); }
    }
  } finally {
    server.stop(); globalThis.fetch = originalFetch;
    names.forEach((name, index) => { if (prior[index] === undefined) delete process.env[name]; else process.env[name] = prior[index]; });
  }
  fs.mkdirSync("evidence/fast-tts", { recursive: true });
  fs.writeFileSync(`evidence/fast-tts/${mobile ? "phone" : "desktop"}-renders.json`, `${JSON.stringify(readings, null, 2)}\n`);
}

/** Opt-in measured browser audio signal, using the same client/route/provider
 * chain for both revisions. Never runs a paid request in the stubbed cases. */
export async function measureFastTtsLatency(browser: Browser): Promise<void> {
  const { expect } = await import("bun:test");
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/tts/route");
  const os = await import("node:os");
  const root = path.resolve(".artifacts/fast-tts/latency");
  const base = path.join(root, "base"); fs.mkdirSync(base, { recursive: true });
  const reference = "c49d27a33391f70b9d87b4c8f1a62a8b98058e8d";
  const files = ["SpeakButton.tsx", "SpeakMenu.tsx", "ttsSession.ts", "ttsKaraoke.ts"];
  for (const file of files) {
    const result = Bun.spawnSync(["git", "show", `${reference}:src/components/feed/${file}`], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error("baseline source unavailable");
    fs.writeFileSync(path.join(base, file), result.stdout);
  }
  const routeSource = Bun.spawnSync(["git", "show", `${reference}:src/app/api/tts/route.ts`], { stdout: "pipe", stderr: "pipe" });
  if (routeSource.exitCode) throw new Error("baseline route unavailable");
  fs.writeFileSync(path.join(base, "route.ts"), routeSource.stdout);
  const baseline = await import(path.join(base, "route.ts"));
  const answer = "The first sentence should start speaking immediately. The next sentences should arrive while the first one plays. A single tap in the conversation header starts reading the answer. A second tap stops the voice immediately. Starting another answer cancels the previous read. Highlighting follows the sentence that is being spoken.";
  const fixture = path.join(root, "latency.fixture.tsx");
  fs.writeFileSync(fixture, `import { createRoot } from "react-dom/client";
import { SpeakButton as Base } from "./base/SpeakButton";
import { SpeakButton } from "@/components/feed/SpeakButton";
import { conversationSpeech } from "@/components/feed/conversationSpeech";
const text = ${JSON.stringify(answer)};
conversationSpeech("measurement").select({ id: "answer", text, roots: () => Array.from(document.querySelectorAll("[data-tts-body]")) });
createRoot(document.getElementById("root")!).render(<div data-feed-kind="answer"><header><h1>Speech measurement</h1>{location.search.includes("base") ? <Base text={text}/> : <SpeakButton scope="measurement" header/>}</header><div data-tts-message="answer"><div data-tts-body>{text}</div></div></div>);`);
  const configRoot = path.join(os.homedir(), ".config");
  const readSetting = (name: string): string | null => {
    for (const folder of ["delegatus", "agent-log-viewer", "live-log-viewer"]) {
      try { const value = fs.readFileSync(path.join(configRoot, folder, name), "utf8").trim(); if (value) return value; } catch { /* next installed spelling */ }
    }
    return null;
  };
  const key = process.env.SONIOX_API_KEY?.trim() || readSetting("soniox-api-key");
  if (!key) throw new Error("configured Soniox key unavailable for latency acceptance");
  const names = ["LLV_TTS_BACKEND", "SONIOX_API_KEY", "LLV_TTS_SONIOX_MODEL", "LLV_TTS_SONIOX_VOICE", "LLV_TTS_SONIOX_LANGUAGE"];
  const prior = names.map((name) => process.env[name]);
  const values = ["soniox", key, process.env[names[2]!] || readSetting("tts-model-soniox") || "tts-rt-v2", process.env[names[3]!] || readSetting("tts-voice-soniox") || "Adrian", process.env[names[4]!] || readSetting("tts-language-soniox") || "en"];
  names.forEach((name, index) => { process.env[name] = values[index]; });
  const info = { backend: "soniox", lockedByEnv: false, options: [{ id: "soniox", available: true, keyPath: "$CONFIG/soniox-api-key", model: values[2], voice: values[3], language: values[4], cap: 4000 }] };
  let mode: "base" | "candidate" = "base";
  const server = await serveEvidenceFixture(path.join(root, "bundle-server"), fixture, {
    "/api/tts/backend": info,
    "/api/tts": (request: Request) => (mode === "base" ? baseline.POST : POST)(new NextRequest(request)),
  });
  const resume = process.env.LLV_TTS_RESUME_LATENCY === "1";
  const results: Record<string, unknown>[] = resume ? JSON.parse(fs.readFileSync("evidence/fast-tts/latency.json", "utf8")).results : [];
  try {
    const replayOnly = process.env.LLV_TTS_LIVE_REPLAY === "1";
    for (let trial = replayOnly ? 10 : resume ? 7 : 1; trial <= 10; trial++) {
      for (const revision of ["base", "candidate"] as const) {
        if (replayOnly && revision === "base") continue;
        if (results.some((result) => result.trial === trial && result.revision === revision && result.cache === "cold page")) continue;
        mode = revision;
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
        try {
          await context.addInitScript(() => {
            const NativeContext = window.AudioContext;
            const NativeAudio = window.Audio;
            const analysers: { analyser: AnalyserNode; element?: HTMLAudioElement; context: AudioContext }[] = [];
            let tap = 0; let onset = 0;
            const timeline: { start: number; duration: number }[] = [];
            const makeAnalyser = (context: AudioContext) => { const analyser = context.createAnalyser(); analyser.fftSize = 256; analyser.connect(context.destination); return analyser; };
            const attachContext = (context: AudioContext) => {
              const analyser = makeAnalyser(context); analysers.push({ analyser, context });
              const create = context.createBufferSource.bind(context);
              context.createBufferSource = () => { const node = create(); const start = node.start.bind(node); node.start = ((when: number) => { timeline.push({ start: when, duration: node.buffer?.duration ?? 0 }); start(when); }) as typeof node.start; const connect = node.connect.bind(node); node.connect = ((target: AudioNode) => connect(target === context.destination ? analyser : target)) as typeof node.connect; return node; };
              return context;
            };
            window.AudioContext = new Proxy(NativeContext, { construct(target, args) { return attachContext(new target(...args)); } });
            let monitor: AudioContext | null = null;
            window.Audio = function (src?: string) {
              const element = new NativeAudio(src);
              monitor ??= new NativeContext(); void monitor.resume();
              const analyser = makeAnalyser(monitor); monitor.createMediaElementSource(element).connect(analyser);
              analysers.push({ analyser, element, context: monitor }); return element;
            } as unknown as typeof Audio;
            document.addEventListener("click", (event) => {
              if ((event.target as Element)?.closest("[data-tts-trigger]") && !tap) tap = performance.now();
            }, true);
            const samples = new Float32Array(256);
            const timer = setInterval(() => {
              if (!tap || onset) return;
              for (const { analyser, element, context } of analysers) {
                if (context.state !== "running") continue;
                if (element && (element.muted || !element.src.startsWith("blob:"))) continue;
                analyser.getFloatTimeDomainData(samples);
                if (samples.some((sample) => Math.abs(sample) > 0.001)) { onset = performance.now(); break; }
              }
            }, 2);
            (window as unknown as { audioEvidence: () => unknown }).audioEvidence = () => ({ tap, onset, latency: onset - tap,
              timeline, audio: analysers.map(({ context }) => ({ rate: context.sampleRate, baseLatency: context.baseLatency, outputLatency: context.outputLatency })), timer });
            (window as unknown as { resetAudioEvidence: () => void }).resetAudioEvidence = () => { tap = 0; onset = 0; timeline.length = 0; };
          });
          const page = await context.newPage();
          const statuses: number[] = []; page.on("response", (response) => { if (new URL(response.url()).pathname === "/api/tts") statuses.push(response.status()); });
          let requests = 0; page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/tts") requests++; });
          const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`${server.base}?${revision}`);
          const control = page.locator("[data-tts-trigger]"); await control.waitFor();
          await control.click();
          try {
            await page.waitForFunction(() => (window as unknown as { audioEvidence: () => { onset: number } }).audioEvidence().onset > 0, undefined, { timeout: 45000 });
          } catch {
            const signal = await page.evaluate(() => (window as unknown as { audioEvidence: () => Record<string, unknown> }).audioEvidence());
            results.push({ trial, revision, cache: "cold page", failure: "no browser speech signal within 45000 ms", responseStatuses: statuses, ...signal });
            console.log(`speech signal ${revision} trial ${trial}: failed (${statuses.join(",")})`);
            continue;
          }
          const signal = await page.evaluate(() => (window as unknown as { audioEvidence: () => Record<string, unknown> }).audioEvidence());
          results.push({ trial, revision, cache: "cold page", responseStatuses: statuses, ...signal });
          if (trial === 10 && revision === "candidate") {
            await page.waitForFunction(() => document.querySelector('[data-tts-trigger][data-tts-phase="idle"]'), undefined, { timeout: 60000 });
            const complete = await page.evaluate(() => (window as unknown as { audioEvidence: () => Record<string, unknown> }).audioEvidence());
            results.push({ trial, revision, cache: "complete cold read", ...complete });
            const beforeReplay = requests;
            await page.evaluate(() => (window as unknown as { resetAudioEvidence: () => void }).resetAudioEvidence());
            await control.click();
            await page.waitForFunction(() => (window as unknown as { audioEvidence: () => { onset: number } }).audioEvidence().onset > 0);
            const replay = await page.evaluate(() => (window as unknown as { audioEvidence: () => Record<string, unknown> }).audioEvidence());
            results.push({ trial, revision, cache: "cached replay", newRequests: requests - beforeReplay, ...replay });
            expect(requests - beforeReplay).toBe(0);
            console.log(`speech signal cached replay: ${Number(replay.latency).toFixed(1)} ms`);
          }
          await control.click();
          expect(errors).toEqual([]);
          console.log(`speech signal ${revision} trial ${trial}: ${Number(signal.latency).toFixed(1)} ms`);
        } finally { await context.close(); }
      }
    }
  } finally {
    server.stop(); names.forEach((name, index) => { if (prior[index] === undefined) delete process.env[name]; else process.env[name] = prior[index]; });
    const evidence = { reference, answer, provider: { backend: "soniox", model: values[2], voice: values[3], language: values[4], rate: 24000 }, chunks: (await import("@/lib/ttsChunks")).chunkSpeech(answer, { backend: "soniox", language: values[4] }), responseFormats: { base: "mp3", candidate: "pcm_s16le" }, browser: browser.version(), viewport: { width: 390, height: 844 }, route: "ephemeral loopback / production handler / real provider", measurement: "tap to first unmuted browser sample above 0.001, sampled every 2 ms; physical device unmeasured", results };
    fs.mkdirSync("evidence/fast-tts", { recursive: true });
    fs.writeFileSync(process.env.LLV_TTS_LIVE_REPLAY === "1" ? "evidence/fast-tts/replay-latency.json" : "evidence/fast-tts/latency.json", `${JSON.stringify(evidence, null, 2)}\n`);
  }
  expect(results.filter((result) => result.cache === "cold page")).toHaveLength(process.env.LLV_TTS_LIVE_REPLAY === "1" ? 1 : 20);
}

/** The same seat hand-over in the desktop and phone drivers: provenance is
 * released after the answered record and reply are already visible. */
export async function captureSeatMandateHandover(browser: Browser, base: string, mobile: boolean): Promise<void> {
  const { expect } = await import("bun:test");
  const surface = mobile ? "phone" : "desktop";
  const out = path.resolve(`.artifacts/seat-handover/${surface}`);
  fs.mkdirSync(out, { recursive: true });
  const frames: Record<string, unknown>[] = [];
  for (const engine of ["claude", "codex"] as const) for (const handover of ["answered", "adopted"] as const)
    for (const locale of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
      const label = `${engine}-${handover}-${scheme}-${locale}`;
      const query = mobile ? "kanban=1&seatless=donly&firstmessage=s" : "scenario=first-message&case=s";
      const { context, page, pageErrors } = await openFixture(browser, `${base}?${query}&engine=${engine}&handover=${handover}#p=atlas`,
        { width: mobile ? 390 : 1440, height: mobile ? 844 : 900 }, scheme, locale, "reduce", mobile);
      try {
        await page.addStyleTag({ content: "[data-attention-toast] { display: none !important; }" });
        if (mobile) {
          await page.locator("[data-mobile2-seat-open]").first().click();
          await page.locator('[data-orchestrator-sheet-mode="create"]').waitFor();
        }
        await page.locator("[data-orchestrator-confirm]").first().click();
        await page.locator("[data-mandate-card]").first().waitFor();
        /* Until the launch's own record arrives the card holds the mandate the
           page expected to send, and a section opened then keeps that text
           until it is reopened (MandateCard). The fixture's seat delivers a
           one-line mandate of its own: open the card once it shows that. */
        await page.waitForFunction(() => /·\s*1\s+\S+\s*·/.test(document.querySelector("[data-mandate-card] .text-muted")?.textContent ?? ""));
        await page.locator("[data-mandate-card] summary").first().click();
        await page.waitForFunction(() => document.querySelector("[data-mandate-card] details[open] > div")?.textContent?.includes("Keep the project moving."));
        await page.evaluate(() => {
          const sink = { lapses: [] as string[] };
          (window as unknown as { __seatHandover: typeof sink }).__seatHandover = sink;
          const scan = () => {
            const root = document.querySelector("[data-log-feed-scroller]");
            if (!root) { sink.lapses.push("no feed"); return; }
            const clone = root.cloneNode(true) as HTMLElement;
            clone.querySelectorAll("[data-mandate-card]").forEach((card) => card.remove());
            if (root.querySelectorAll("[data-mandate-card]").length !== 1) sink.lapses.push("card count");
            if ((clone.textContent ?? "").includes("Keep the project moving.")) sink.lapses.push("mandate outside card");
            if (root.querySelector("[data-user-bubble]")) sink.lapses.push("operator bubble");
          };
          new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
          scan();
        });
        const read = () => page.evaluate(() => {
          const root = document.querySelector("[data-log-feed-scroller]")!;
          const card = root.querySelector<HTMLElement>("[data-mandate-card]")!;
          const rect = card.getBoundingClientRect();
          const clone = root.cloneNode(true) as HTMLElement;
          clone.querySelectorAll("[data-mandate-card]").forEach((node) => node.remove());
          return {
            cards: root.querySelectorAll("[data-mandate-card]").length,
            recordKind: card.closest("[data-feed-kind]")?.getAttribute("data-feed-kind") ?? null,
            open: card.querySelector("details")!.hasAttribute("open"),
            height: rect.height, top: rect.top, left: rect.left, width: rect.width,
            text: card.querySelector("details")!.textContent,
            outside: (clone.textContent ?? "").includes("Keep the project moving."),
            userBubbles: root.querySelectorAll("[data-user-bubble]").length,
            json: /structured launch recovery|"phase"|\{\s*"/.test(root.textContent ?? ""),
            danger: [...root.querySelectorAll("[class*=danger]")].filter((node) => [...node.classList].some((token) => /^(text|bg|border)-danger/.test(token))).length,
            overflow: document.documentElement.scrollWidth - innerWidth,
            beforeReply: card.closest("[data-feed-kind]")?.nextElementSibling?.textContent?.includes("Looking at the export test.") ?? false,
          };
        });
        const initial = await read();
        await page.screenshot({ path: path.join(out, `${label}-pending.png`) });
        await page.evaluate(() => {
          const evidence = (window as unknown as { evidence: { advanceFirstMessage(): void } }).evidence;
          evidence.advanceFirstMessage(); evidence.advanceFirstMessage();
        });
        await page.waitForFunction(() => document.querySelector("[data-log-feed-scroller]")?.textContent?.includes("Looking at the export test."), undefined, { timeout: 25_000 });
        const held = await read();
        await page.screenshot({ path: path.join(out, `${label}-evidence-pending.png`) });
        await page.evaluate(() => (window as unknown as { evidence: { releaseFirstMessageEvidence(): void } }).evidence.releaseFirstMessageEvidence());
        await page.waitForTimeout(200);
        const resolved = await read();
        await page.screenshot({ path: path.join(out, `${label}-evidence-resolved.png`) });
        const lapses = await page.evaluate(() => (window as unknown as { __seatHandover: { lapses: string[] } }).__seatHandover.lapses);
        frames.push({ engine, handover, locale, scheme, initial, held, resolved, lapses, pageErrors });
        for (const state of [initial, held, resolved]) {
          expect(state.cards).toBe(1); expect(state.open).toBe(true);
          expect(state.outside).toBe(false); expect(state.userBubbles).toBe(0);
          expect(state.json).toBe(false); expect(state.danger).toBe(0); expect(state.overflow).toBeLessThanOrEqual(1);
          expect(Math.abs(state.height - initial.height)).toBeLessThanOrEqual(2);
          expect(state.text).toBe(initial.text);
          expect(Math.abs(state.top - initial.top)).toBeLessThanOrEqual(2);
        }
        expect(held.beforeReply).toBe(true); expect(resolved.beforeReply).toBe(true);
        /* One card for both engines, whatever record the mandate arrived in. */
        expect([held.recordKind, resolved.recordKind]).toEqual(["card", "card"]);
        expect(lapses).toEqual([]); expect(pageErrors).toEqual([]);
      } finally { await context.close(); }
    }
  fs.mkdirSync("evidence/first-message", { recursive: true });
  fs.writeFileSync(`evidence/first-message/${surface}-handover.json`, JSON.stringify({ surface, width: mobile ? 390 : 1440, frames }, null, 2) + "\n");
}


/** The question's last row stays within its fieldset and clear of its choices. */
export async function capturePrototypeSkipRows(page: Page, scope: string) {
  return page.locator(scope).evaluate(frame => [...frame.querySelectorAll<HTMLButtonElement>("[data-prototype-question-skip]")].map(row => {
    const box = row.getBoundingClientRect(); const style = getComputedStyle(row); const fieldset = row.closest("fieldset"); const field = fieldset?.getBoundingClientRect();
    const options = [...fieldset?.querySelectorAll("[data-prototype-option], [data-prototype-other]") ?? []];
    const group = fieldset?.querySelector("[role=radiogroup], [role=group]");
    return { question: row.dataset.prototypeQuestionSkip, checked: row.getAttribute("aria-checked") === "true", disabled: row.disabled, height: box.height,
      label: row.textContent ?? "", reason: row.getAttribute("aria-label") ?? "", optionsOpacity: group ? Number(getComputedStyle(group).opacity) : 1,
      markBackground: getComputedStyle(row.querySelector("[data-prototype-skip-mark]")!).backgroundColor,
      insideFieldset: !!fieldset && fieldset.dataset.prototypeQuestion === row.dataset.prototypeQuestionSkip,
      background: style.backgroundColor, borderStyle: style.borderTopStyle,
      clipped: !field || box.left < field.left - 0.5 || box.right > field.right + 0.5 || box.top < field.top - 0.5 || box.bottom > field.bottom + 0.5 || row.scrollWidth > row.clientWidth + 1,
      overlapsOptions: options.some(option => { const other = option.getBoundingClientRect(); return box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom; }) };
  }));
}

/** Shared questionnaire readings for the board and phone evidence drivers. */
export async function capturePrototypeQuestions(page: Page, phone: boolean) {
  const skipRows = await capturePrototypeSkipRows(page, phone ? "[data-mobile2-sheet=prototype-review]" : "[data-prototype-review] [role=dialog]");
  const reading = await page.evaluate((phone) => {
    const frame = document.querySelector<HTMLElement>(phone ? "[data-mobile2-sheet=prototype-review]" : "[data-prototype-review] [role=dialog]")!;
    const questions = frame.querySelector<HTMLElement>("[data-prototype-questions]")!;
    const stage = frame.querySelector<HTMLElement>("[data-prototype-gallery]");
    const bounds = frame.getBoundingClientRect();
    const options = [...frame.querySelectorAll<HTMLElement>("[data-prototype-option], [data-prototype-other]")];
    const pillOverflow = [...frame.querySelectorAll<HTMLElement>("[data-prototype-recommended]")].filter(pill => {
      const box = pill.getBoundingClientRect(); const row = pill.closest("button")!.getBoundingClientRect();
      return box.left < row.left || box.right > row.right + 0.5;
    }).length;
    const actions = [...frame.querySelectorAll<HTMLElement>("[data-prototype-save], [data-prototype-skip]")].map(button => {
      const b = button.getBoundingClientRect(); return { text: button.textContent, visible: b.top >= bounds.top && b.bottom <= bounds.bottom + 0.5, x: b.x, y: b.y, width: b.width };
    });
    const marks = [...frame.querySelectorAll<HTMLElement>("[data-prototype-mark]")].map(mark => {
      const box = mark.getBoundingClientRect();
      return { multiple: mark.closest("button")!.getAttribute("role") === "checkbox", radius: parseFloat(getComputedStyle(mark).borderTopLeftRadius), width: box.width };
    });
    /* A button is as tall as its words need (44 at least): the recommended pill adds nothing. */
    const heightExcess = Math.max(...options.map(button => {
      const style = getComputedStyle(button); const words = button.querySelector<HTMLElement>("[data-prototype-label]")!.getBoundingClientRect().height;
      const need = words + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      return button.getBoundingClientRect().height - Math.max(44, need);
    }));
    const unpicked = options.filter(o => o.getAttribute("aria-checked") === "false");
    const decision = frame.querySelector<HTMLElement>("[data-prototype-decision]");
    return { heightExcess, markLetters: [...frame.querySelectorAll("[data-prototype-mark]")].filter(m => (m.textContent ?? "").trim() !== "").length,
      hints: frame.querySelectorAll("[data-prototype-hint]").length,
      unpickedFaded: unpicked.length > 0 && unpicked.every(o => parseFloat(getComputedStyle(o).opacity) < 1),
      statusLine: decision ? decision.querySelector("span")?.textContent ?? null : null, decisionText: decision?.textContent ?? null,
      title: frame.querySelector<HTMLElement>(phone ? "h2" : "header p")?.textContent ?? null,
      sideways: frame.scrollWidth - frame.clientWidth, questionWidth: questions.getBoundingClientRect().width,
      stageWidth: stage?.getBoundingClientRect().width ?? null, questionCount: frame.querySelectorAll("[data-prototype-question]").length,
      optionHeight: Math.min(...options.map(o => o.getBoundingClientRect().height)), pillOverflow, marks, actions,
      actionsWidth: frame.querySelector<HTMLElement>("[data-prototype-actions]")?.getBoundingClientRect().width ?? null,
      readonly: options.every(o => (o as HTMLButtonElement).disabled), skipped: Boolean(frame.querySelector("[data-prototype-skipped]")) };
  }, phone);
  const alignment = await capturePrototypeAlignment(page, phone ? "[data-mobile2-sheet=prototype-review]" : "[data-prototype-review] [role=dialog]");
  return { ...reading, skipRows, alignment };
}

/** Where each option, «Інше» and skip row puts its first line of words, measured from the text range: a one-line row is centred, a wrapped one starts at the top. The mark and the pill are read against the first line. */
export async function capturePrototypeAlignment(page: Page, scope: string) {
  return page.locator(scope).evaluate(frame => [...frame.querySelectorAll<HTMLElement>("[data-prototype-option], [data-prototype-other], [data-prototype-question-skip]")].map(button => {
    const label = button.querySelector<HTMLElement>("[data-prototype-label]")!;
    const range = document.createRange(); range.selectNodeContents(label.firstChild!);
    const textLines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top)));
    const first = range.getClientRects()[0]!; const row = button.getBoundingClientRect(); const style = getComputedStyle(button);
    const mark = button.querySelector<HTMLElement>("[data-prototype-mark], [data-prototype-skip-mark]")!.getBoundingClientRect();
    const pill = button.querySelector<HTMLElement>("[data-prototype-recommended]")?.getBoundingClientRect();
    const centre = (box: { top: number; height: number }) => box.top + box.height / 2;
    /* An inline pill that wraps under a one-line text makes the row two lines tall: it counts as a line and is not read against the first one. */
    const pillWrapped = Boolean(pill) && centre(pill!) > first.bottom;
    const lines = [...textLines, ...(pillWrapped ? [Infinity] : [])];
    const inner = { top: row.top + parseFloat(style.borderTopWidth), bottom: row.bottom - parseFloat(style.borderBottomWidth) };
    return { option: button.getAttribute("data-prototype-option") ?? button.getAttribute("data-prototype-other") ?? `skip:${button.getAttribute("data-prototype-question-skip")}`, lines: lines.length,
      padding: parseFloat(style.paddingTop), above: first.top - inner.top, below: inner.bottom - first.bottom,
      textOffset: centre(first) - (inner.top + inner.bottom) / 2, markOffset: centre(mark) - centre(first), pillOffset: pill && !pillWrapped ? centre(pill) - centre(first) : null };
  }));
}


/** Read-aloud provider voice choices, rendered by both existing surface drivers. */
export async function captureReadAloudVoiceMenu(browser: Browser, mobile: boolean): Promise<void> {
  const { expect } = await import("bun:test");
  const os = await import("node:os");
  const out = process.env.LLV_TTS_EVIDENCE_DIR || path.join(os.homedir(), "Pictures/delegatus-review/read-aloud-voice");
  fs.mkdirSync(out, { recursive: true });
  const server = await serveEvidenceFixture(path.resolve(".artifacts/read-aloud-voice", mobile ? "phone" : "desktop"), mobile ? "src/components/mobile/issue1671Evidence.fixture.tsx" : undefined);
  const readings: unknown[] = [];
  const states = ["loaded", "filtered", "typed-unlisted", "loading", "failed", "unconfigured", "locked", "selected-unknown", "long-selected-name", "alert-voice-not-found"] as const;
  try {
    for (const locale of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) for (const width of mobile ? [320, 390] : [1440, 1000]) {
      const height = mobile ? (width === 320 ? 640 : 844) : width === 1000 ? 700 : 900;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?${mobile ? "fast-tts=1&runtime=structured#c=conversation_running" : "scenario=fast-tts#c=conversation_export-impl"}`, { width, height }, scheme, locale, "reduce", mobile);
      let state: typeof states[number] = "loaded";
      const longVoiceName = `Narrator${"A".repeat(80)}`;
      const voices = () => Array.from({ length: 12 }, (_, i) => ({ id: `voice-${i}`, name: i === 0 ? state === "long-selected-name" ? longVoiceName : "Delegatus" : `Narrator ${i}`, own: i < 2 }));
      let listCalls = 0; let synthesisCalls = 0; const saves: unknown[] = [];
      let release: (() => void) | undefined;
      let controlsReachable: { provider: boolean; voiceInput: boolean } | undefined;
      const speech = () => ({ backend: "elevenlabs", lockedByEnv: false, options: [
        { id: "openai", available: false, keyPath: "$CONFIG/openai-api-key", model: "gpt-4o-mini-tts", voice: "alloy", cap: 4000 },
        { id: "elevenlabs", available: state !== "unconfigured", keyPath: "$CONFIG/elevenlabs-api-key", model: "eleven_v4_turbo", voice: state === "selected-unknown" || state === "alert-voice-not-found" ? "unknown-voice" : "voice-0", voiceLockedByEnv: state === "locked", cap: 4000 },
        { id: "soniox", available: false, keyPath: "$CONFIG/soniox-api-key", model: "tts-rt-v2", voice: "Adrian", cap: 4000 },
      ] });
      try {
        await page.route("**/api/tts/backend", async (route) => {
          if (route.request().method() === "POST") saves.push(route.request().postDataJSON());
          await route.fulfill({ json: speech() });
        });
        await page.route("**/api/tts/voices?*", async (route) => {
          listCalls++;
          if (state === "loading") await new Promise<void>((resolve) => { release = resolve; });
          if (state === "failed") { await route.fulfill({ status: 502, json: { error: "Missing voices_read permission", code: "provider-refused" } }); return; }
          await route.fulfill({ json: { backend: "elevenlabs", voices: voices(), truncated: false, selected: { id: state === "selected-unknown" ? "unknown-voice" : "voice-0", name: state === "selected-unknown" ? null : state === "long-selected-name" ? longVoiceName : "Delegatus", known: state !== "selected-unknown" } } });
        });
        await page.route("**/api/tts", async (route) => {
          if (route.request().method() !== "POST") { await route.fallback(); return; }
          synthesisCalls++; expect(route.request().postDataJSON().mode).toBe("pcm");
          await route.fulfill({ status: 422, json: { error: "Unknown voice", code: "voice-not-found", voice: "unknown-voice" } });
        });
        for (const next of states) {
          state = next; const beforeCalls = listCalls; const beforeSaves = saves.length;
          await page.reload();
          const control = page.locator(mobile ? "[data-tts-message] [data-tts-trigger]" : "[data-kanban-reader=conversation_export-impl] [data-tts-message] [data-tts-trigger]").last();
          await control.waitFor({ timeout: 20000 });
          await page.waitForFunction(() => [...document.querySelectorAll("[data-tts-trigger]")].some((node) => !(node as HTMLButtonElement).disabled));
          const prefix = `${mobile ? "phone" : "desktop"}-${width}-${locale}-${scheme}-${state}`;
          if (state === "alert-voice-not-found") {
            await control.click(); const alert = page.locator("[data-tts-alert]"); await alert.waitFor();
            const reading = await alert.evaluate((node) => ({ text: node.textContent, wordBreak: getComputedStyle(node).wordBreak, sideways: node.scrollWidth > node.clientWidth }));
            expect(reading.text).toContain("unknown-voice"); expect(reading.wordBreak).not.toBe("break-all"); expect(reading.sideways).toBe(false); expect(synthesisCalls).toBe(1);
            await page.screenshot({ path: path.join(out, `${prefix}.png`) });
            await alert.screenshot({ path: path.join(out, `${prefix}-detail.png`) });
            readings.push({ width, height, locale, scheme, state, reading }); continue;
          }
          await control.click({ button: "right" }); const menu = page.locator("[data-tts-menu]"); await menu.waitFor();
          const group = menu.locator("[data-tts-voice-group]"); const input = group.locator("input");
          if (state === "loading") await group.getByText(locale === "en" ? "Loading voices…" : "Завантаження голосів…", { exact: true }).waitFor();
          else if (state === "failed") await group.getByRole("alert").waitFor();
          else if (state === "locked") await group.locator("[data-tts-voice-locked]").waitFor();
          else if (state !== "unconfigured") await group.locator("[data-tts-voice]").first().waitFor();
          if (state === "filtered") await input.fill("Narrator 1");
          if (state === "typed-unlisted") await input.fill("typed-voice-id");
          await group.scrollIntoViewIfNeeded();
          if (["typed-unlisted", "selected-unknown", "failed"].includes(state)) await group.locator(state === "typed-unlisted" ? "[data-tts-typed]" : "[role=alert]").scrollIntoViewIfNeeded();
          const reading = await menu.evaluate((node) => {
            const box = node.getBoundingClientRect(); const input = node.querySelector("input");
            const rows = [...node.querySelectorAll("[data-tts-voice]")].map((row) => { const r = row.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; });
            const summary = node.querySelector<HTMLElement>("[data-tts-summary]");
            const providerVoice = node.querySelector<HTMLElement>('[data-tts-provider][aria-checked="true"] [data-tts-provider-voice]');
            const selectedVoice = node.querySelector<HTMLElement>('[data-tts-voice][aria-checked="true"] span.min-w-0.flex-1');
            const textFits = (element: HTMLElement | null) => element ? element.scrollWidth <= element.clientWidth + 1 : false;
            return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, background: getComputedStyle(node).backgroundColor, sideways: node.scrollWidth > node.clientWidth, inputHeight: input?.getBoundingClientRect().height ?? null, inputFont: input ? getComputedStyle(input).fontSize : null, placeholder: input?.placeholder ?? null, placeholderColor: input ? getComputedStyle(input, "::placeholder").color : null, textColor: input ? getComputedStyle(input).color : null, providerRows: [...node.querySelectorAll("[data-tts-provider]")].map((row) => row.textContent ?? ""), lockedRows: node.querySelectorAll("[data-tts-voice-locked]").length, retry: (() => { const retry = [...node.querySelectorAll<HTMLElement>("[role=alert] button")][0]; const alert = retry?.closest("[role=alert]"); if (!retry || !alert) return null; const range = document.createRange(); range.selectNodeContents(alert.firstChild!); return { textLeft: range.getBoundingClientRect().left, buttonLeft: retry.getBoundingClientRect().left, buttonHeight: retry.getBoundingClientRect().height }; })(), rows, more: node.querySelector("[data-tts-voice-more]")?.textContent, summaryText: summary?.textContent, providerVoiceText: providerVoice?.textContent, selectedVoiceText: selectedVoice?.textContent, summaryFits: textFits(summary), providerVoiceFits: textFits(providerVoice), selectedVoiceFits: textFits(selectedVoice) };
          });
          expect(reading.left).toBeGreaterThanOrEqual(0); expect(reading.right).toBeLessThanOrEqual(width); expect(reading.top).toBeGreaterThanOrEqual(0); expect(reading.bottom).toBeLessThanOrEqual(height);
          expect(reading.sideways).toBe(false); expect(reading.background).not.toBe("rgba(0, 0, 0, 0)"); expect(reading.rows.length).toBeLessThanOrEqual(6);
          for (const row of reading.rows) { expect(row.top).toBeGreaterThanOrEqual(reading.top); expect(row.bottom).toBeLessThanOrEqual(reading.bottom); }
          for (let i = 1; i < reading.rows.length; i++) expect(reading.rows[i]!.top).toBeGreaterThanOrEqual(reading.rows[i - 1]!.bottom);
          if (state !== "locked") {
            expect(reading.placeholder).toBe(locale === "en" ? "Voice name or id" : "Назва або id голосу");
            expect(reading.placeholderColor).not.toBe(reading.textColor);
          }
          if (state === "failed") {
            expect(reading.retry).not.toBeNull();
            expect(Math.abs(reading.retry!.buttonLeft - reading.retry!.textLeft)).toBeLessThanOrEqual(1);
            if (mobile) expect(reading.retry!.buttonHeight).toBeGreaterThanOrEqual(44); else expect(reading.retry!.buttonHeight).toBeLessThan(36);
          }
          if (state === "locked") { expect(reading.inputHeight).toBeNull(); expect(reading.rows.length).toBe(0); expect(reading.more).toBeUndefined(); expect(reading.lockedRows).toBe(1); expect(await menu.textContent()).not.toMatch(/type to narrow|уточніть пошук/); }
          if (state !== "locked" && mobile) { expect(reading.inputHeight).toBeGreaterThanOrEqual(44); expect(reading.inputFont).toBe("16px"); for (const row of reading.rows) expect(row.height).toBeGreaterThanOrEqual(44); }
          if (state === "loaded") expect(reading.more).toContain("6");
          if (state === "long-selected-name") {
            expect(reading.summaryText).toContain(longVoiceName);
            expect(reading.providerVoiceText).not.toContain(longVoiceName);
            expect(reading.selectedVoiceText).toContain(longVoiceName);
            expect(reading.summaryFits).toBe(true);
            expect(reading.providerVoiceFits).toBe(true);
            expect(reading.selectedVoiceFits).toBe(true);
            const provider = menu.locator('[data-tts-provider][aria-checked="true"]');
            await provider.scrollIntoViewIfNeeded();
            const providerReachable = await provider.isVisible();
            expect(providerReachable).toBe(true);
            await input.scrollIntoViewIfNeeded();
            const voiceInputReachable = await input.isVisible();
            expect(voiceInputReachable).toBe(true);
            controlsReachable = { provider: providerReachable, voiceInput: voiceInputReachable };
          }
          if (state === "unconfigured") expect(listCalls).toBe(beforeCalls);
          if (state === "locked") expect(await input.count()).toBe(0);
          if (state === "loaded") expect(reading.providerRows.join(" ")).not.toContain("Delegatus ·");
          if (state === "selected-unknown") expect(await group.getByRole("alert").textContent()).toContain("unknown-voice");
          await page.screenshot({ path: path.join(out, `${prefix}.png`) });
          await menu.screenshot({ path: path.join(out, `${prefix}-detail.png`) });
          if (state === "filtered") { await group.locator("[data-tts-voice]").first().click(); await menu.waitFor({ state: "hidden" }); expect(saves.slice(beforeSaves)).toEqual([{ backend: "elevenlabs", voice: "voice-1" }]); }
          if (state === "typed-unlisted") { await input.press("Enter"); await menu.waitFor({ state: "hidden" }); expect(saves.slice(beforeSaves)).toEqual([{ backend: "elevenlabs", voice: "typed-voice-id" }]); }
          release?.(); release = undefined;
          readings.push({ width, height, locale, scheme, state, reading, ...(controlsReachable ? { controlsReachable } : {}) });
        }
        expect(pageErrors).toEqual([]);
      } finally { release?.(); await context.close(); }
    }
    fs.mkdirSync("evidence/read-aloud-voice", { recursive: true });
    fs.writeFileSync(`evidence/read-aloud-voice/${mobile ? "phone" : "desktop"}.json`, JSON.stringify({ readings }, null, 2) + "\n");
  } finally { server.stop(); }
}

/* The pane ring as it was drawn before it moved onto the compositor: a
   registered angle animated on a conic gradient. Kept here only as the
   reference the new ring is compared against, pixel for pixel. */
const LEGACY_RING_CSS = `
@property --legacy-angle { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
.legacy-ring::before {
  content: ""; pointer-events: none; position: absolute; inset: -2px; z-index: 1; border-radius: 12px; padding: 2px;
  background: conic-gradient(from var(--legacy-angle), transparent 0deg 30deg, var(--pane-glow) 100deg, transparent 170deg 210deg, var(--pane-glow) 280deg, transparent 350deg 360deg);
  -webkit-mask: linear-gradient(black 0 0) content-box, linear-gradient(black 0 0); -webkit-mask-composite: xor;
  mask: linear-gradient(black 0 0) content-box, linear-gradient(black 0 0); mask-composite: exclude;
}`;

type RingReading = { width: number; height: number; scheme: string; failures: string[]; [key: string]: unknown };

/** The attention cues of a conversation waiting for the operator, shared by
    the board and phone drivers. Over the fixture's waiting conversation:
    the ring is a compositor animation (transform only, the 3.4s lap), it
    turns, it matches the previous drawing pixel for pixel at five angles in
    the pane's own size and in both themes, reduced motion stills it at the
    angle the old ring started from, and the ring and the halos that grow a
    shadow hold their frame while the composer has the focus and resume when it
    loses it. */
export async function captureAttentionRing(browser: Browser, base: string, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  const readings: RingReading[] = [];
  const widths = phone ? [390, 430] : [1440, 900];
  const ANGLES = [0, 45, 135, 225, 300];
  const LAP_S = 3.4;
  for (const width of widths) for (const scheme of ["light", "dark"] as const) {
    const height = phone ? 844 : 900;
    const failures: string[] = [];
    const label = `${phone ? "phone" : "desktop"}-${width}-${scheme}`;
    const { context, page, pageErrors } = await openFixture(browser, `${base}#c=conversation_links-impl`, { width, height }, scheme, "en", "no-preference", phone);
    try {
      await page.addStyleTag({ content: "[data-attention-toast] { display: none !important; }" });
      await page.waitForSelector(".pane-attention-ring .pane-attention-comets");
      const motion = await page.evaluate(async () => {
        const comets = document.querySelector<HTMLElement>(".pane-attention-comets")!;
        const ring = comets.parentElement!;
        const animation = document.getAnimations().find((candidate) => (candidate as CSSAnimation).animationName === "pane-orbit") as CSSAnimation | undefined;
        const keyframes = animation ? (animation.effect as KeyframeEffect).getKeyframes() : [];
        const properties = new Set(keyframes.flatMap((frame) => Object.keys(frame).filter((key) => !["offset", "easing", "composite", "computedOffset"].includes(key))));
        const timing = animation?.effect?.getComputedTiming();
        const before = getComputedStyle(comets).transform;
        await new Promise((resolve) => setTimeout(resolve, 600));
        const after = getComputedStyle(comets).transform;
        const frame = ring.getBoundingClientRect();
        const pane = ring.parentElement!.querySelector("section")!.getBoundingClientRect();
        return {
          target: animation ? (animation.effect as KeyframeEffect).target === comets : false,
          properties: [...properties], duration: timing?.duration, iterations: timing?.iterations, direction: timing?.direction, playState: animation?.playState,
          turned: before !== after,
          ringOutset: { left: pane.left - frame.left, top: pane.top - frame.top, right: frame.right - pane.right, bottom: frame.bottom - pane.bottom },
          ringSize: { width: Math.round(frame.width), height: Math.round(frame.height) },
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          colour: getComputedStyle(ring.parentElement!).getPropertyValue("--pane-glow").trim(),
        };
      });
      if (!motion.target) failures.push("pane-orbit does not animate the comets element");
      if (motion.properties.join() !== "transform") failures.push(`pane-orbit animates ${motion.properties.join(",") || "nothing"}, not transform alone`);
      if (motion.duration !== 3400 || motion.iterations !== Infinity || motion.playState !== "running") failures.push(`lap ${motion.duration} x ${motion.iterations} ${motion.playState}`);
      if (!motion.turned) failures.push("the comets did not turn in 600 ms");
      for (const [edge, value] of Object.entries(motion.ringOutset)) if (Math.abs(value - 2) > 1) failures.push(`the ring sits ${value}px off the card's ${edge} edge, not 2`);
      if (motion.overflowX > 0) failures.push(`the page overflows sideways by ${motion.overflowX}px`);

      /* Pixel comparison with the previous drawing, at the pane's own size. */
      const size = motion.ringSize;
      const box = { width: Math.min(size.width - 4, width - 40), height: Math.min(size.height - 4, 420) };
      await page.addStyleTag({ content: LEGACY_RING_CSS });
      const shot = async (variant: "legacy" | "current", angle: number) => {
        await page.evaluate(({ variant, angle, box, lap }) => {
          document.getElementById("ring-probe")?.remove();
          const probe = document.createElement("div");
          probe.id = "ring-probe";
          probe.style.cssText = `position:fixed;left:0;top:0;width:${box.width + 24}px;height:${box.height + 24}px;background:#fff;z-index:2147483647;`;
          const card = document.createElement("div");
          card.style.cssText = `position:absolute;left:12px;top:12px;width:${box.width}px;height:${box.height}px;--pane-glow:var(--color-warning);`;
          if (variant === "legacy") {
            /* The registered angle does not inherit: it is set on the pseudo-element itself, as its keyframes did. */
            card.classList.add("legacy-ring");
            const rule = document.createElement("style");
            rule.textContent = `#ring-probe .legacy-ring::before { --legacy-angle: ${angle}deg; }`;
            probe.append(rule);
          } else {
            card.innerHTML = '<span class="pane-attention-ring"><span class="pane-attention-comets"></span></span>';
            const comets = card.querySelector<HTMLElement>(".pane-attention-comets")!;
            comets.style.animationPlayState = "paused";
            comets.style.animationDelay = `${-(angle / 360) * lap}s`;
          }
          probe.append(card);
          document.body.append(probe);
        }, { variant, angle, box, lap: LAP_S });
        await page.waitForTimeout(120);
        return page.screenshot({ clip: { x: 0, y: 0, width: box.width + 24, height: box.height + 24 } });
      };
      const comparisons: { angle: number; ringPixels: number; differing: number; share: number; maxChannelDifference: number }[] = [];
      for (const angle of ANGLES) {
        const legacy = await sharp(await shot("legacy", angle)).raw().toBuffer({ resolveWithObject: true });
        const current = await sharp(await shot("current", angle)).raw().toBuffer({ resolveWithObject: true });
        if (angle === 45 || angle === 225) {
          fs.writeFileSync(path.join(out, `${label}-${angle}-legacy.png`), await sharp(legacy.data, { raw: legacy.info }).png().toBuffer());
          fs.writeFileSync(path.join(out, `${label}-${angle}-current.png`), await sharp(current.data, { raw: current.info }).png().toBuffer());
        }
        const channels = legacy.info.channels;
        let ringPixels = 0, differing = 0, maxChannelDifference = 0;
        for (let at = 0; at < legacy.data.length; at += channels) {
          const lit = legacy.data[at]! < 250 || legacy.data[at + 1]! < 250 || legacy.data[at + 2]! < 250 || current.data[at]! < 250 || current.data[at + 1]! < 250 || current.data[at + 2]! < 250;
          if (!lit) continue;
          ringPixels += 1;
          const difference = Math.max(Math.abs(legacy.data[at]! - current.data[at]!), Math.abs(legacy.data[at + 1]! - current.data[at + 1]!), Math.abs(legacy.data[at + 2]! - current.data[at + 2]!));
          maxChannelDifference = Math.max(maxChannelDifference, difference);
          if (difference > 48) differing += 1;
        }
        const share = ringPixels ? differing / ringPixels : 1;
        comparisons.push({ angle, ringPixels, differing, share: Number(share.toFixed(4)), maxChannelDifference });
        if (ringPixels < 200) failures.push(`angle ${angle}: only ${ringPixels} ring pixels drawn`);
        if (share > 0.02) failures.push(`angle ${angle}: ${(share * 100).toFixed(1)}% of the ring's pixels differ from the previous drawing`);
      }
      await page.evaluate(() => document.getElementById("ring-probe")?.remove());

      /* The shadow-growing halos hold while the composer has the focus. */
      const halo = await page.evaluate(async () => {
        const badge = document.createElement("span");
        badge.className = "card-status-attention";
        badge.style.cssText = "position:fixed;left:0;bottom:0;width:20px;height:20px;border-radius:10px;";
        document.body.append(badge);
        /* The standing liveness motion of a board: a running agent's glyph (an SVG group the main thread animates) and a pulsing status dot. */
        const live = document.createElement("div");
        live.style.cssText = "position:fixed;left:30px;bottom:0;width:20px;height:20px;";
        live.innerHTML = '<span class="mglyph" data-live="1"><svg viewBox="0 0 16 16"><g class="mg-turn"><circle cx="8" cy="3" r="2" /></g></svg></span><span class="animate-pulse" style="display:block;width:6px;height:6px;"></span>';
        document.body.append(live);
        const field = document.querySelector<HTMLTextAreaElement>("textarea[data-composer-field]");
        const comets = document.querySelector(".pane-attention-comets")!;
        const state = () => getComputedStyle(badge).animationPlayState;
        const turning = () => getComputedStyle(comets).animationPlayState;
        const glyph = () => getComputedStyle(live.querySelector(".mg-turn")!).animationPlayState;
        const dot = () => getComputedStyle(live.querySelector(".animate-pulse")!).animationPlayState;
        const reading = { running: state(), ring: turning(), glyph: glyph(), dot: dot(), field: Boolean(field) } as Record<string, unknown>;
        field?.focus();
        reading.focused = state();
        reading.ringFocused = turning();
        reading.glyphFocused = glyph();
        reading.dotFocused = dot();
        reading.rootMarked = document.documentElement.hasAttribute("data-composer-focused");
        field?.blur();
        reading.blurred = state();
        reading.ringBlurred = turning();
        reading.glyphBlurred = glyph();
        reading.dotBlurred = dot();
        badge.remove();
        live.remove();
        return reading;
      });
      if (halo.running !== "running" || halo.focused !== "paused" || halo.blurred !== "running" || halo.ring !== "running" || halo.ringFocused !== "paused" || halo.ringBlurred !== "running" || halo.glyph !== "running" || halo.glyphFocused !== "paused" || halo.glyphBlurred !== "running" || halo.dot !== "running" || halo.dotFocused !== "paused" || halo.dotBlurred !== "running" || !halo.field || !halo.rootMarked) failures.push(`pause while the composer has the focus: ${JSON.stringify(halo)}`);
      await page.screenshot({ path: path.join(out, `${label}.png`) });
      if (pageErrors.length) failures.push(`page errors: ${pageErrors.join(" | ")}`);
      readings.push({ width, height, scheme, failures, motion, comparisons, halo });
    } finally { await context.close(); }

    /* Reduced motion: the ring stays, still, where the old one began. */
    const calm = await openFixture(browser, `${base}#c=conversation_links-impl`, { width, height }, scheme, "en", "reduce", phone);
    try {
      await calm.page.waitForSelector(".pane-attention-ring .pane-attention-comets");
      const still = await calm.page.evaluate(() => {
        const comets = document.querySelector<HTMLElement>(".pane-attention-comets")!;
        return { animations: document.getAnimations().filter((candidate) => (candidate as CSSAnimation).animationName === "pane-orbit").length, transform: getComputedStyle(comets).transform };
      });
      const reading = readings.at(-1)!;
      reading.reduced = still;
      if (still.animations !== 0 || (still.transform !== "none" && still.transform !== "matrix(1, 0, 0, 1, 0, 0)")) reading.failures.push(`reduced motion leaves ${JSON.stringify(still)}`);
    } finally { await calm.context.close(); }
  }
  const failures = readings.flatMap((reading) => reading.failures.map((failure) => `${phone ? "phone" : "desktop"} ${reading.width} ${reading.scheme}: ${failure}`));
  return { failures, readings };
}

/** The existing Telegram settings panel, used by both browser evidence drivers. */
export async function captureTelegramMultiBot(browser: Browser, base: string, out: string, phone: boolean) {
  const readings: unknown[] = [];
  const viewports = phone ? [{ width: 390, height: 844 }] : [{ width: 1440, height: 900 }, { width: 1000, height: 700 }];
  for (const { width, height } of viewports) {
    for (const lang of ["en", "uk"] as const) for (const scheme of ["light", "dark"] as const) {
      for (const scene of ["multi-one", "multi-kicked", "multi-refused", "multi-ready"]) {
        const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
        let railDot: { dot: number[]; opens: boolean } | null = null;
        try {
          await context.addInitScript(({ lang, scheme }) => { localStorage.setItem("llv_lang", lang); localStorage.setItem("llv_theme", scheme); }, { lang, scheme });
          const page = await context.newPage();
          await page.goto(`${base}/?bot=${scene}#p=atlas`);
          if (phone) {
            await page.locator('[data-mobile2-open="menu"]').first().click();
            await page.locator('[data-mobile2-menu-row="accounts"]').click();
            await page.locator("[data-mobile2-telegram] button").first().click();
            /* The panel's status dot is a 44 px target of its own, and a tap on the row's button still reaches the button. */
            await page.locator("[data-telegram-bot-entry] [data-settings-dot]").waitFor();
            const entry = await page.locator("[data-telegram-bot-entry]").evaluate((section) => {
              const dot = section.querySelector<HTMLElement>("[data-settings-dot]")!.getBoundingClientRect();
              const open = section.querySelector<HTMLElement>("[data-telegram-bot-open]")!;
              const box = open.getBoundingClientRect();
              return { dot: [Math.round(dot.width), Math.round(dot.height)], opens: open.contains(document.elementFromPoint(box.left + 4, box.top + box.height / 2)) };
            });
            if (entry.dot[0]! < 44 || entry.dot[1]! < 44 || !entry.opens) throw new Error(`rail Telegram dot ${JSON.stringify(entry)}`);
            railDot = entry;
          } else {
            await page.locator("[data-rail-menu]").click();
            await page.locator("[data-rail-menu-settings]").click();
            await page.locator('[data-settings-section-row="telegram"]').click();
          }
          /* The phone panel's bot row opens the Settings window on Telegram; a chat's bots are on its page. */
          if (phone) await page.locator("[data-telegram-bot-open]").click();
          const panel = page.locator("[data-settings-window], [data-mobile2-sheet='settings']");
          await panel.locator("[data-telegram-settings]").waitFor();
          const row = panel.locator("[data-telegram-chat-row]").filter({ hasText: "Team Reports" }).first();
          await row.waitFor();
          const key = `${phone ? "phone" : "desktop"}-${width}-${lang}-${scheme}-${scene}`;
          const frames: string[] = [];
          const capture = async (suffix = "") => {
            const name = `${key}${suffix}.png`;
            await page.screenshot({ path: path.join(out, name) });
            frames.push(name);
          };
          await capture();
          const before = await panel.evaluate(el => ({ panelWidth: el.getBoundingClientRect().width, overflow: el.scrollWidth - el.clientWidth,
            controls: [...el.querySelectorAll<HTMLElement>("button,input,select")].map(c => ({ label: c.getAttribute("aria-label"), disabled: (c as HTMLButtonElement).disabled })) }));
          if (before.overflow > 1) throw new Error(`${key}: window overflows horizontally`);
          if (scene === "multi-one") {
            await panel.locator("[data-telegram-add-bot] [data-settings-row='link']").click();
            await panel.locator("[data-telegram-add-bot-page]").waitFor();
            await capture("-add");
            await panel.locator('input[type="password"]').fill("12345:" + "not-a-real-token-".repeat(2) + "fake");
            await panel.locator('button[type="submit"]').click();
            await page.waitForFunction(() => (window as unknown as { evidence: { botPosts: Array<{action: string}> } }).evidence.botPosts.some(p => p.action === "add_bot"));
          } else {
            await row.locator("[data-settings-row='link']").first().click();
            await panel.locator("[data-telegram-chat-page]").waitFor();
            await capture("-chat");
            if (scene === "multi-kicked") {
              const states = await panel.locator("[data-telegram-bot-posting-state]").allTextContents();
              const removed = lang === "uk" ? "видалено з чату" : "removed from the chat";
              const mayPost = translate(lang, "settings.telegram.bot.canPost");
              if (states.length !== 2 || !states[0]?.includes(removed) || !states[1]?.includes(mayPost)) throw new Error(`${key}: bot posting states are not visible in words: ${JSON.stringify(states)}`);
            }
            if (scene === "multi-refused" && !await panel.locator('[data-telegram-delivery="refused"]').isVisible()) throw new Error("refused chat is hidden");
            if (scene === "multi-ready") {
              await panel.locator("[data-telegram-posts-as]").selectOption("release_fixture_bot");
              await page.waitForFunction(() => (document.querySelector("[data-telegram-posts-as]") as HTMLSelectElement)?.value === "release_fixture_bot");
              await page.locator("[data-settings-back]").click();
              await panel.locator("[data-telegram-sending-bot] [data-settings-row='link']").first().click();
              await panel.getByRole("button", { name: lang === "uk" ? "Видалити" : "Remove", exact: true }).click();
              const confirm = panel.getByRole("button", { name: lang === "uk" ? "Підтвердити" : "Confirm", exact: true });
              await capture("-remove");
              await confirm.click();
              await page.waitForFunction(() => (window as unknown as { evidence: { botPosts: Array<{action: string}> } }).evidence.botPosts.some(p => p.action === "remove_bot"));
            }
          }
          const actions = await page.evaluate(() => (window as unknown as { evidence: { botPosts: Array<{action: string}> } }).evidence.botPosts.map(p => p.action));
          readings.push({ key, width, height, ...before, actions, frames, ...(railDot ? { railDot } : {}) });
        } finally { await context.close(); }
      }
    }
  }
  return readings;
}

/* ---- The one Settings window (docs/design/settings-redo/build-brief.md §7) ---- */

type SettingsSurfaceName = "window" | "privacy" | "telegram" | "voice";
interface SettingsFrame {
  surface: SettingsSurfaceName;
  name: string;
  /** `?settings=<scene>` on the fixture; `&dev=` picks the voice devices. */
  scene: string;
  query?: string;
  section?: string;
  /** The page is opened at a public name instead of loopback. */
  remote?: boolean;
  /** The row to press, then what else to do: every step runs through the product's own controls. */
  steps?: (page: Page, phone: boolean) => Promise<unknown>;
  /** The state's defining element, in view at the frame. */
  defining?: string;
  details?: boolean;
  /** Text that must be absent from the surface, Details opened. */
  absent?: RegExp;
  /** The window scrolled itself to this state: where it stopped falls between lines too. */
  landed?: boolean;
  desktopOnly?: boolean;
  phoneOnly?: boolean;
}

const rowButton = (page: Page, attr: string) => page.locator(`[${attr}] [data-settings-row="link"]`).first();
const pressRow = async (page: Page, attr: string) => { await rowButton(page, attr).scrollIntoViewIfNeeded(); await rowButton(page, attr).click(); };
const openDot = async (page: Page, attr: string) => {
  const dot = page.locator(`[${attr}] [data-settings-dot]`).first();
  await dot.scrollIntoViewIfNeeded();
  await dot.click();
  await page.locator("[data-settings-dot-popover]").waitFor();
};
/* A private chat is open to agents from the start, and its switch turns one person off: the list's word, the page's
   switch and whether a test post is offered must all say the same thing. */
const PERSON_OPEN = 'data-telegram-chat-row="700000303"', PERSON_OFF = 'data-telegram-chat-row="700000404"';
const personRow = async (page: Page, row: string, open: boolean) => {
  const lang = await page.evaluate(() => localStorage.getItem("llv_lang") === "uk" ? "uk" : "en");
  const word = translate(lang, open ? "settings.telegram.chat.personOpen" : "settings.telegram.chat.personOff");
  const shown = (await page.locator(`[${row}] [data-settings-row-value]`).innerText()).trim();
  if (shown !== word) throw new Error(`the list says «${shown}» for a person agents ${open ? "may" : "may not"} write to`);
};
const personPage = (row: string, open: boolean, press = false) => async (page: Page) => {
  await personRow(page, row, press ? !open : open);
  await pressRow(page, row);
  const toggle = page.locator("[data-telegram-chat-switch]");
  if (press) await toggle.click();
  await page.locator(`[data-telegram-chat-switch][aria-checked=${open}]`).waitFor({ timeout: 10_000 });
  /* The switch slides: the frame shows where it stopped. */
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  const offered = await page.locator("[data-telegram-chat-test]").count();
  if (Boolean(offered) !== open) throw new Error(`a test post is ${offered ? "" : "not "}offered while the switch is ${open ? "on" : "off"}`);
};
/* A person who stopped the bot: the page names the block or the missing Start and its cure, and its switch promises no delivery. */
const stoppedPage = (row: string, line: string, folded = false) => async (page: Page) => {
  if (folded) await page.locator("[data-telegram-inactive-fold]").click();
  await pressRow(page, row);
  const text = await page.locator("[data-telegram-chat-page]").innerText();
  const lang = await page.evaluate(() => localStorage.getItem("llv_lang") === "uk" ? "uk" : "en");
  if (text.includes(translate(lang, "telegram.bot.privateOn"))) throw new Error("the switch says the person opened the bot");
  if (!(await page.locator(line).innerText()).includes("Start")) throw new Error("the page does not name the cure");
};
const foldedDot = (row: string) => async (page: Page) => { await page.locator("[data-telegram-inactive-fold]").click(); await openDot(page, row); };
const PERSON_REFUSED = 'data-telegram-chat-row="700000505"', PERSON_NEVER = 'data-telegram-chat-row="700000606"', PERSON_GONE = 'data-telegram-chat-row="700000707"';
const NO_KEY_OR_SPEND = /\bkeys?\b|\bcap\b|spend|\$|ключ|витрат|межа/i;
const OPEN_MENU = async (page: Page, phone: boolean) => {
  await page.locator(phone ? '[data-mobile2-open="menu"]' : "[data-rail-menu]").first().click();
  await page.locator(phone ? '[data-mobile2-menu-row="settings"]' : "[data-rail-menu-settings]").click();
};
const toolPage = (name: string) => async (page: Page) => pressRow(page, `data-voice-tool-server="${name}"`);
const openFeature = (feature: string) => async (page: Page) => {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("delegatus:open-keys", { detail: { key: "openai" } })));
  const row = page.locator(`[data-openai-service="${feature}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await page.locator(`[data-openai-feature-page="${feature}"]`).waitFor();
};
const removeTool = (name: string) => async (page: Page) => {
  await toolPage(name)(page);
  await page.locator("[data-voice-tool-action='remove']").click();
  await page.waitForFunction(() => document.activeElement?.matches("[data-voice-tools]"), undefined, { timeout: 10_000 });
};

const planKeys = (scene: string, selector: string, interact?: (row: Locator) => Promise<unknown>, remote = false): SettingsFrame => ({
  ...(remote ? { remote } : {}),
  surface: "window", name: `chatgpt-plan-${scene}`, scene: "voice-file", query: `chatgptplan=${scene}`, section: "keys",
  steps: async page => {
    const row = page.locator("[data-keys-row='chatgpt-plan']");
    await row.waitFor();
    if (await row.evaluate(element => element.previousElementSibling?.getAttribute("data-keys-row")) !== "openai")
      throw new Error("ChatGPT plan must follow the OpenAI key");
    await interact?.(row);
    const read = await row.evaluate(element => {
      const left = (node: Element) => { const range = document.createRange(); range.selectNodeContents(node); return range.getClientRects()[0]!.left; };
      const input = element.querySelector<HTMLInputElement>("[data-chatgpt-plan-paste] input");
      let clipped = 0;
      if (input) {
        const style = getComputedStyle(input);
        const pen = document.createElement("canvas").getContext("2d")!;
        pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        clipped = pen.measureText(input.placeholder).width - (input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
      }
      return { offColumn: left(element.querySelector("span.font-semibold")!) - left(element.previousElementSibling!.querySelector("span.font-semibold")!), clipped };
    });
    if (Math.abs(read.offColumn) > 1) throw new Error(`The plan row starts ${read.offColumn.toFixed(1)} px off the key names`);
    if (read.clipped > 0) throw new Error(`The address placeholder is cut by ${read.clipped.toFixed(1)} px`);
  },
  defining: `[data-keys-row='chatgpt-plan']${selector}`,
});
const noPlanAction = async (row: Locator) => {
  if (await row.locator("button").count()) throw new Error("A read-only plan row offered an action");
};
const PLAN_FRAMES = [
  planKeys("disconnected", "[data-chatgpt-plan-state='not_connected'] [data-chatgpt-plan-start]"),
  planKeys("connecting", "[data-chatgpt-plan-state='connecting'] button"),
  planKeys("waiting", "[data-chatgpt-plan-state='connecting'] [data-chatgpt-plan-paste] input"),
  /* Opened at a public address: pressing the button opens no tab. The row says what will happen, with the link, the field and this attempt's tunnel. */
  planKeys("remote", "[data-chatgpt-plan-state='connecting'] [data-chatgpt-plan-tunnel='53682']", async row => {
    await row.locator("[data-chatgpt-plan-start]").click();
    await row.locator("[data-chatgpt-plan-open]").waitFor();
    if (row.page().context().pages().length !== 1) throw new Error("A remote sign-in opened a tab before its guidance was on screen");
    for (const part of ["remote", "clipboard", "paste-submit"]) await row.locator(`[data-chatgpt-plan-${part}]`).waitFor();
  }, true),
  /* Reloaded while it waited: the same link and tunnel, with nothing pressed. */
  planKeys("remote-returned", "[data-chatgpt-plan-state='connecting'] [data-chatgpt-plan-open]", undefined, true),
  planKeys("remote-denied", "[data-chatgpt-plan-state='connecting'] [data-chatgpt-plan-clipboard-state='denied']", async row => {
    await row.locator("[data-chatgpt-plan-start]").click();
    await row.locator("[data-chatgpt-plan-clipboard]").click();
  }, true),
  planKeys("refused", "[data-chatgpt-plan-state='connecting'] [data-chatgpt-plan-paste-refusal='paste_other_attempt']", async row => {
    await row.locator("[data-chatgpt-plan-paste] input").fill("http://127.0.0.1:1/auth/callback?state=fixture&code=fixture");
    await row.locator("[data-chatgpt-plan-paste-submit]").click();
  }),
  planKeys("ended", "[data-chatgpt-plan-state='not_connected'] [data-chatgpt-plan-paste-refusal='paste_no_attempt']", async row => {
    await row.locator("[data-chatgpt-plan-paste] input").fill("http://127.0.0.1:1/auth/callback?state=fixture&code=fixture");
    await row.locator("[data-chatgpt-plan-paste-submit]").click();
    // The field goes with the attempt and the list moves up under the pointer: no row is framed hovered.
    await row.locator("[data-chatgpt-plan-paste]").waitFor({ state: "detached" });
    await row.page().mouse.move(0, 0);
  }),
  planKeys("connected", " [data-keys-menu][role=menu]", async row => {
    await row.locator("[data-chatgpt-plan-menu]").click();
    const menu = row.getByRole("menu");
    await menu.locator("[data-keys-menu-item='plan-usage'][role=menuitem]").waitFor();
    await menu.locator("[data-keys-menu-item='plan-sign-out'][role=menuitem]").waitFor();
  }),
  planKeys("firstUse", "[data-chatgpt-plan-state='connected'] button"),
  planKeys("missingModel", "[data-chatgpt-plan-state='connected']"),
  planKeys("disabled", "[data-chatgpt-plan-state='plan_disabled'] [data-chatgpt-plan-start]"),
  planKeys("notEligible", "[data-chatgpt-plan-state='plan_disabled']", async row => {
    await row.locator("[role=status]").nth(1).waitFor();
    await row.locator("[data-chatgpt-plan-start]").waitFor();
  }),
  planKeys("requestInvalid", "[data-chatgpt-plan-state='plan_disabled']", async row => {
    await row.locator("[role=status]").nth(1).waitFor();
    await row.locator("[data-chatgpt-plan-start]").waitFor();
  }),
  planKeys("reconnect", "[data-chatgpt-plan-state='reconnect_required'] [data-chatgpt-plan-start]", async row => {
    const actions = await row.locator("button:not([data-chatgpt-plan-menu])").count();
    if (actions !== 1) throw new Error(`A rejected registration offered ${actions} actions`);
  }),
  planKeys("limit", "[data-chatgpt-plan-state='plan_limit'] [data-keys-menu]", async row => {
    await row.locator("[data-chatgpt-plan-menu]").click();
    await row.locator("[data-keys-menu-item='plan-usage'][role=menuitem]").waitFor();
  }),
  planKeys("retry-later", "[data-chatgpt-plan-state='retry_later'] [data-keys-menu]", async row => {
    await row.locator("[data-chatgpt-plan-menu]").click();
    await row.locator("[data-keys-menu-item='plan-usage'][role=menuitem]").waitFor();
  }),
  planKeys("staging", "[data-chatgpt-plan-state='off_staging']", noPlanAction),
  planKeys("unsupported", "[data-chatgpt-plan-state='off_unsupported_platform']", noPlanAction),
  planKeys("declined", "[data-chatgpt-plan-state='not_connected'] [data-chatgpt-plan-start]"),
  planKeys("unconfirmed", " a[href='https://chatgpt.com/settings']"),
  planKeys("connected-unconfirmed", " a[href='https://chatgpt.com/settings']", async row => {
    if (!(await row.innerText()).includes("OpenAI did not confirm sign-out")
      && !(await row.innerText()).includes("OpenAI не підтвердив вихід")) throw new Error("The connected account lost its revocation warning");
  }),
  planKeys("error", "[data-chatgpt-plan-state='error']", noPlanAction),
  planKeys("member", "[data-chatgpt-plan-state='connected']", async row => {
    await noPlanAction(row);
    if ((await row.innerText()).includes("Example account")) throw new Error("A member saw the plan owner's account");
  }),
  { surface: "voice", name: "chatgpt-plan-billing", scene: "voice-file", section: "voice",
    query: "chatgptplan=billing&dev=default", details: true, defining: "[data-chatgpt-plan-billing='plan']" },
  { surface: "voice", name: "chatgpt-plan-fallback", scene: "voice-file", section: "voice",
    query: "chatgptplan=fallback&dev=default", details: true, defining: "[data-chatgpt-plan-billing='key']" },
  { surface: "voice", name: "chatgpt-plan-blocked", scene: "voice-file", section: "voice",
    query: "chatgptplan=blocked&dev=default", details: true, defining: "[data-chatgpt-plan-billing='blocked']",
    steps: async page => {
      const text = await page.locator("[data-chatgpt-plan-billing='blocked']").innerText();
      if (!/No backend request was charged to the API key|Запит до бекенда не оплачувався ключем API/.test(text))
        throw new Error("Blocked billing does not explain that the API key was not charged");
    } },
] satisfies SettingsFrame[];

const SETTINGS_FRAMES: SettingsFrame[] = [
  /* The window. */
  { surface: "window", name: "from-menu", scene: "telegram-rest", steps: OPEN_MENU, defining: "[data-settings-title], [data-settings-section-row='general']" },
  { surface: "window", name: "keys-on-key", scene: "voice-file", steps: async (page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("delegatus:open-keys", { detail: { key: "openai" } }))), defining: "[data-header-menu-page='keys'] [data-keys-row='openai']" },
  /* A feature the OpenAI key serves, opened from its row under «Keys»: its choices are rows of the page, with no box around them. */
  { surface: "window", name: "keys-feature", scene: "voice-file", steps: openFeature("dictation"), defining: "[data-openai-feature-page='dictation'] [role=radiogroup]", absent: /Now [A-Z]|Зараз / },
  { surface: "window", name: "keys-feature-no-key", scene: "voice-missing", steps: openFeature("read"), defining: "[data-openai-feature-page='read'] [data-openai-add-key]" },
  /* An option without its key lands on that key, whichever key it is. */
  { surface: "window", name: "keys-feature-add-soniox", scene: "voice-missing", steps: async (page) => { await openFeature("read")(page); await page.locator("[data-openai-add-key='soniox']").click(); }, defining: "[data-header-menu-page='keys'] [data-keys-row='soniox']" },
  { surface: "window", name: "keys-feature-chosen", scene: "voice-file", steps: async (page) => { await openFeature("memory")(page); await page.locator("[data-openai-option='openai'] input").check(); }, defining: "[data-openai-option='openai'][data-selected]" },
  { surface: "window", name: "notice-opens-privacy", scene: "privacy-notice", steps: async (page) => { await page.locator("[data-telemetry-notice] button").first().click(); }, defining: "[data-telemetry-settings]" },
  /* First run: the setup guide fills the screen, and the install notice's button still opens a window a person can reach. */
  { surface: "window", name: "over-onboarding", scene: "privacy-notice", steps: async (page) => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("llv:open-onboarding", { detail: { mode: "guide", step: null } })));
    await page.locator("[data-onboarding-dialog]").waitFor();
    /* While the guide is open the notice is the guide's own line (docs/design/onboarding-v2.md §12.2). */
    await page.locator("[data-onboarding-dialog] [data-telemetry-guide-notice] button").first().click();
  }, defining: "[data-telemetry-settings]" },
  { surface: "window", name: "memory", scene: "telegram-rest", section: "memory", defining: "[data-memory-page]" },
  { surface: "window", name: "roles", scene: "telegram-rest", section: "roles", defining: "[data-header-menu-workers]" },
  { surface: "window", name: "general", scene: "telegram-rest", section: "general", defining: "[data-header-menu-page='settings']" },
  { surface: "window", name: "back-from-page", scene: "telegram-rest", section: "telegram", steps: async (page) => { await pressRow(page, 'data-telegram-chat-row="-1000000000101"'); await page.locator("[data-settings-back]").click(); }, defining: '[data-telegram-chat-row="-1000000000101"]' },
  /* Privacy. */
  { surface: "privacy", name: "rest", scene: "privacy-rest", section: "privacy", defining: "[data-swarm-setting]" },
  { surface: "privacy", name: "swarm-on", scene: "privacy-swarm", section: "privacy", defining: "[data-swarm-setting] [role=switch][aria-checked=true]" },
  { surface: "privacy", name: "locked", scene: "privacy-locked", section: "privacy", defining: "[data-telemetry-ping]:disabled" },
  { surface: "privacy", name: "consent-failed", scene: "privacy-consent-failed", section: "privacy", defining: "[data-subscription-api-retry]" },
  /* From the read failure one control reads the setting again. */
  { surface: "privacy", name: "consent-retry", scene: "privacy-consent-failed", section: "privacy", steps: async (page) => { await page.locator("[data-subscription-api-retry]").click(); }, defining: "[data-subscription-api-retry]" },
  { surface: "privacy", name: "ping-refused", scene: "privacy-rest", query: "refuse=1", section: "privacy", steps: async (page) => page.locator("[data-telemetry-ping]").click(), defining: "[role=alert]" },
  { surface: "privacy", name: "direct-refused", scene: "privacy-rest", query: "refuse=1", section: "privacy", steps: async (page) => page.locator("[data-subscription-api] [role=switch]").click(), defining: "[data-subscription-api] [role=alert]" },
  { surface: "privacy", name: "swarm-refused", scene: "privacy-rest", query: "refuse=1", section: "privacy", steps: async (page) => page.locator("[data-swarm-setting] [role=switch]").click(), defining: "[data-swarm-setting] [role=alert]" },
  { surface: "privacy", name: "commit-account-resolved", scene: "privacy-rest", section: "privacy",
    defining: "[data-commit-account=resolved]" },
  { surface: "privacy", name: "commit-account-unresolved", scene: "privacy-commit-account-unresolved", section: "privacy",
    defining: "[data-commit-account=unresolved]" },
  { surface: "privacy", name: "commit-attribution-off", scene: "privacy-rest", section: "privacy",
    steps: async page => page.locator("[data-commit-attribution] [role=switch]").click(),
    defining: "[data-commit-attribution] [role=switch][aria-checked=false]" },
  { surface: "privacy", name: "details", scene: "privacy-rest", section: "privacy", details: true, defining: "[data-settings-details]" },
  /* Telegram. */
  { surface: "telegram", name: "no-bot", scene: "telegram-none", section: "telegram", defining: "[data-telegram-bot-token='missing']" },
  { surface: "telegram", name: "clone-only", scene: "telegram-clone", section: "telegram", defining: '[data-telegram-chat-row="-1000000000202"]' },
  { surface: "telegram", name: "rest", scene: "telegram-rest", section: "telegram", defining: "[data-telegram-bot-row]" },
  { surface: "telegram", name: "popover-bot", scene: "telegram-rest", section: "telegram", steps: async (page) => openDot(page, "data-telegram-bot-row"), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "popover-refused", scene: "telegram-rest", section: "telegram", steps: async (page) => openDot(page, 'data-telegram-chat-row="-1000000000303"'), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "popover-clone", scene: "telegram-rest", section: "telegram", steps: async (page) => openDot(page, 'data-telegram-chat-row="-1000000000202"'), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "bot-page", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-bot-row"), defining: "[data-telegram-bot-token='saved']", absent: /Atlas support|Release notes|Підтримка Atlas|Реліз-нотатки|Last checked|Перевірено/ },
  { surface: "telegram", name: "token-rejected", scene: "telegram-rejected", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-bot-row"), defining: "[data-telegram-bot-token='rejected']", absent: /Atlas team|Atlas support|Release notes|Підтримка Atlas|Реліз-нотатки|Last checked|Перевірено/ },
  { surface: "telegram", name: "webhook-elsewhere", scene: "telegram-webhook", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-bot-row"), defining: "[data-telegram-bot-page] [role=status]" },
  { surface: "telegram", name: "sending-rejected", scene: "telegram-sending-rejected", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-sending-bot="atlas_reports_bot"'), defining: "[data-telegram-sending-bot-page] [role=status]" },
  /* A sender removed from its own page: the section again, and the keyboard on its first control. */
  { surface: "telegram", name: "sender-removed", scene: "telegram-sending-rejected", section: "telegram", steps: async (page) => {
    await pressRow(page, 'data-telegram-sending-bot="atlas_reports_bot"');
    const actions = page.locator("[data-telegram-sending-bot-page] [data-settings-row='actions'] button");
    await actions.first().click();
    await actions.first().click();
    await page.waitForFunction(() => document.activeElement?.closest("[data-settings-scroller], [data-mobile2-sheet-body]") && !document.querySelector("[data-settings-back]")?.textContent?.includes("Atlas Reports"), undefined, { timeout: 10_000 });
  }, defining: "[data-telegram-bot-row]", absent: /atlas_reports_bot/ },
  { surface: "telegram", name: "nine-bots", scene: "telegram-nine", section: "telegram", defining: '[data-telegram-sending-bot="atlas_sender_8_bot"]' },
  { surface: "telegram", name: "add-bot", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-add-bot"), defining: "[data-telegram-add-bot-page] input[type=password]" },
  { surface: "telegram", name: "chat-ok", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000101"'), defining: "[data-telegram-posts-as]" },
  { surface: "telegram", name: "chat-refused", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000303"'), defining: "[data-telegram-delivery='refused']", absent: /switch posting on|увімкніть дописи/ },
  { surface: "telegram", name: "chat-clone", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000202"'), defining: "[data-telegram-chat-bot='Nova']" },
  /* Storing a group's messages through its paired clone: off, on with its last read, refused, and refused at the switch. */
  { surface: "telegram", name: "chat-intake-off", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000202"'), defining: "[data-telegram-chat-intake][aria-checked=false]" },
  { surface: "telegram", name: "chat-intake-on", scene: "telegram-intake", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000202"'), defining: "[data-telegram-chat-intake][aria-checked=true]", absent: /intake_|rate_limited/ },
  { surface: "telegram", name: "chat-intake-refused", scene: "telegram-intake-refused", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000202"'), defining: "[data-telegram-intake-refused]", absent: /rate_limited/ },
  { surface: "telegram", name: "chat-intake-not-owner", scene: "telegram-rest", query: "refuse=1", section: "telegram", steps: async (page) => { await pressRow(page, 'data-telegram-chat-row="-1000000000202"'); await page.locator("[data-telegram-chat-intake]").click(); }, defining: "[data-telegram-failure='intake_not_owner_group']" },
  { surface: "telegram", name: "chat-no-suggestion", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000505"'), defining: "[data-telegram-chat-alias]" },
  /* A person's chat: in the list, on its page open and turned off, the switch pressed both ways, and a post the person's side refuses. */
  { surface: "telegram", name: "person-list", scene: "telegram-rest", section: "telegram", steps: async (page) => { await personRow(page, PERSON_OPEN, true); await personRow(page, PERSON_OFF, false); }, defining: `[${PERSON_OFF}]` },
  { surface: "telegram", name: "person-popover", scene: "telegram-rest", section: "telegram", steps: async (page) => openDot(page, PERSON_OFF), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "person-open", scene: "telegram-rest", section: "telegram", steps: personPage(PERSON_OPEN, true), defining: "[data-telegram-chat-switch][aria-checked=true]" },
  { surface: "telegram", name: "person-off", scene: "telegram-rest", section: "telegram", steps: personPage(PERSON_OFF, false), defining: "[data-telegram-chat-switch][aria-checked=false]" },
  { surface: "telegram", name: "person-turned-off", scene: "telegram-rest", section: "telegram", steps: personPage(PERSON_OPEN, false, true), defining: "[data-telegram-chat-switch][aria-checked=false]" },
  { surface: "telegram", name: "person-turned-on", scene: "telegram-rest", section: "telegram", steps: personPage(PERSON_OFF, true, true), defining: "[data-telegram-chat-switch][aria-checked=true]" },
  { surface: "telegram", name: "person-unreachable", scene: "telegram-rest", query: "refuse=1", section: "telegram", steps: async (page) => { await pressRow(page, PERSON_OPEN); await page.locator("[data-telegram-chat-test]").click(); }, defining: "[data-telegram-failure]" },
  /* The three ways a person stops the bot: the dot's popover in the list, and the page. */
  { surface: "telegram", name: "person-blocked-popover", scene: "telegram-people-stopped", section: "telegram", steps: async (page) => openDot(page, PERSON_REFUSED), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "person-never-popover", scene: "telegram-people-stopped", section: "telegram", steps: async (page) => openDot(page, PERSON_NEVER), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "person-gone-popover", scene: "telegram-people-stopped", section: "telegram", steps: foldedDot(PERSON_GONE), defining: "[data-settings-dot-popover]" },
  { surface: "telegram", name: "person-blocked-page", scene: "telegram-people-stopped", section: "telegram", steps: stoppedPage(PERSON_REFUSED, "[data-telegram-delivery=refused]"), defining: "[data-telegram-delivery=refused]" },
  { surface: "telegram", name: "person-never-page", scene: "telegram-people-stopped", section: "telegram", steps: stoppedPage(PERSON_NEVER, "[data-telegram-delivery=refused]"), defining: "[data-telegram-delivery=refused]" },
  { surface: "telegram", name: "person-gone-page", scene: "telegram-people-stopped", section: "telegram", steps: stoppedPage(PERSON_GONE, "[data-telegram-person-blocked]", true), defining: "[data-telegram-person-blocked]" },
  { surface: "telegram", name: "chat-post-refused", scene: "telegram-rest", query: "refuse=1", section: "telegram", steps: async (page) => { await pressRow(page, 'data-telegram-chat-row="-1000000000101"'); await page.locator("[data-telegram-chat-test]").click(); }, defining: "[data-telegram-failure]" },
  { surface: "telegram", name: "chat-long-title", scene: "telegram-long", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000101"'), defining: "[data-telegram-chat-name]" },
  { surface: "telegram", name: "add-chat", scene: "telegram-rest", section: "telegram", steps: async (page) => { await pressRow(page, "data-telegram-add-chat-row"); await page.locator("[data-telegram-add-chat-input]").fill("-1000000000808"); await page.locator("[data-telegram-add-chat-submit]").click(); await page.locator("[data-telegram-add-chat-added]").waitFor(); }, defining: "[data-telegram-add-chat-added]" },
  { surface: "telegram", name: "inactive-fold", scene: "telegram-rest", section: "telegram", steps: async (page) => { await page.locator("[data-telegram-inactive-fold]").scrollIntoViewIfNeeded(); await page.locator("[data-telegram-inactive-fold]").click(); }, defining: '[data-telegram-chat-row="-1000000000606"]' },
  { surface: "telegram", name: "reports", scene: "telegram-rest", section: "telegram", steps: async (page) => page.locator("[data-telegram-project-reports-warning]").scrollIntoViewIfNeeded(), defining: "[data-telegram-project-reports-warning]" },
  { surface: "telegram", name: "reports-name-needed", scene: "telegram-rest", section: "telegram", steps: async (page) => { await page.locator('[data-telegram-project-report="forge"] select').selectOption("atlas-team"); }, defining: '[data-telegram-project-report="forge"] input' },
  { surface: "telegram", name: "reports-link-error", scene: "telegram-rest", section: "telegram", steps: async (page) => { const row = page.locator('[data-telegram-project-report="atlas"]'); await row.locator("select").waitFor({ state: "attached" }); await row.locator("select").selectOption({ index: (await row.locator("option").count()) - 1 }); await row.locator("input").first().fill("https://t.me/bad"); await row.locator("button[type=submit]").click(); await row.locator("[role=alert]").waitFor(); }, defining: '[data-telegram-project-report="atlas"] [role=alert]' },
  { surface: "telegram", name: "folders-custom", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-folders-row"), defining: "[data-telegram-document-root] [data-settings-literal]" },
  { surface: "telegram", name: "folders-default", scene: "telegram-default-folder", section: "telegram", steps: async (page) => pressRow(page, "data-telegram-folders-row"), defining: "[data-telegram-document-root]" },
  { surface: "telegram", name: "details", scene: "telegram-rest", section: "telegram", details: true, defining: "[data-settings-details]" },
  { surface: "telegram", name: "chat-details", scene: "telegram-rest", section: "telegram", steps: async (page) => pressRow(page, 'data-telegram-chat-row="-1000000000303"'), details: true, defining: "[data-settings-details]" },
  /* Voice. */
  { surface: "voice", name: "off", scene: "voice-off", section: "voice", query: "dev=default", defining: "[data-voice-companion-enable][aria-checked=false]" },
  { surface: "voice", name: "codex-plan", scene: "voice-codex", section: "voice", query: "dev=chosen", defining: "[data-voice-companion-plan]", absent: NO_KEY_OR_SPEND },
  { surface: "voice", name: "codex-details", scene: "voice-codex", section: "voice", query: "dev=default", details: true, defining: "[data-settings-details]", absent: NO_KEY_OR_SPEND },
  { surface: "voice", name: "codex-no-call", scene: "voice-nocall", section: "voice", query: "dev=default", defining: "[data-voice-companion-codex]", absent: NO_KEY_OR_SPEND },
  { surface: "voice", name: "codex-limit", scene: "voice-limit", section: "voice", query: "dev=default", defining: "[data-voice-companion-plan]" },
  { surface: "voice", name: "api-file", scene: "voice-file", section: "voice", query: "dev=default", defining: "[data-voice-companion-key]" },
  { surface: "voice", name: "api-env", scene: "voice-env", section: "voice", query: "dev=default", defining: "[data-key-source='env']" },
  { surface: "voice", name: "api-missing", scene: "voice-missing", section: "voice", query: "dev=default", defining: "[data-key-source='missing']" },
  { surface: "voice", name: "popover-key", scene: "voice-missing", section: "voice", query: "dev=default", steps: async (page) => openDot(page, "data-voice-companion-key"), defining: "[data-settings-dot-popover]" },
  { surface: "voice", name: "cap-usage", scene: "voice-file", section: "voice", query: "dev=default", steps: async (page) => pressRow(page, "data-voice-companion-cap-row"), defining: "[data-voice-companion-usage]" },
  { surface: "voice", name: "cap-reserved", scene: "voice-reserved", section: "voice", query: "dev=default", steps: async (page) => pressRow(page, "data-voice-companion-cap-row"), defining: "[data-voice-companion-usage]" },
  { surface: "voice", name: "cap-reached", scene: "voice-reached", section: "voice", query: "dev=default", steps: async (page) => pressRow(page, "data-voice-companion-cap-row"), defining: "[data-voice-companion-usage]" },
  { surface: "voice", name: "cap-incomplete", scene: "voice-incomplete", section: "voice", query: "dev=default", steps: async (page) => pressRow(page, "data-voice-companion-cap-row"), defining: "[data-voice-companion-last-call]" },
  { surface: "voice", name: "cap-refused", scene: "voice-file", query: "dev=default&refuse=1", section: "voice", steps: async (page) => { await pressRow(page, "data-voice-companion-cap-row"); const field = page.locator("[data-voice-companion-cap-input]"); await field.fill("35"); await field.press("Enter"); }, defining: "[data-voice-companion-setting-error]" },
  { surface: "voice", name: "held", scene: "voice-held", section: "voice", query: "dev=default", defining: "[data-voice-companion-stay]" },
  /* The held line's key action lands on «Keys» at the OpenAI key. */
  { surface: "voice", name: "held-opens-keys", scene: "voice-held", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-companion-held-key]").click(), defining: "[data-header-menu-page='keys'] [data-keys-row='openai']" },
  { surface: "voice", name: "uncertain", scene: "voice-uncertain", section: "voice", query: "dev=default", defining: "[data-voice-companion-uncertain]" },
  { surface: "voice", name: "devices-permission", scene: "voice-codex", section: "voice", query: "dev=noperm", steps: async (page) => page.locator("[data-voice-devices]").scrollIntoViewIfNeeded(), defining: "[data-voice-devices-allow]" },
  { surface: "voice", name: "devices-denied", scene: "voice-codex", section: "voice", query: "dev=denied", steps: async (page) => page.locator("[data-voice-devices]").scrollIntoViewIfNeeded(), defining: "[data-voice-device-hint='input']" },
  { surface: "voice", name: "devices-missing", scene: "voice-codex", section: "voice", query: "dev=gone", steps: async (page) => page.locator("[data-voice-devices]").scrollIntoViewIfNeeded(), defining: "[data-device-state='missing']" },
  /* A chosen device's long name reads whole: in the window's wide select, and on the sheet in the line under it. */
  { surface: "voice", name: "devices-chosen", scene: "voice-codex", section: "voice", query: "dev=chosen", steps: async (page) => page.locator("[data-voice-devices]").scrollIntoViewIfNeeded(), defining: "[data-voice-device='input'] select" },
  { surface: "voice", name: "devices-no-speakers", scene: "voice-codex", section: "voice", query: "dev=nosink", steps: async (page) => page.locator("[data-voice-devices]").scrollIntoViewIfNeeded(), defining: "[data-voice-device-hint='output']" },
  { surface: "voice", name: "timer-on", scene: "voice-timer", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-timer-telegram]").scrollIntoViewIfNeeded(), defining: "[data-timer-telegram] [role=switch][aria-checked=true]" },
  { surface: "voice", name: "memory-empty", scene: "voice-codex", section: "voice", query: "dev=default&calls=empty", steps: async (page) => page.locator("[data-call-memory-row-open]").scrollIntoViewIfNeeded(), defining: "[data-call-memory-row-open]" },
  { surface: "voice", name: "memory-list", scene: "voice-codex", section: "voice", query: "dev=default", steps: async (page) => pressRow(page, "data-call-memory-row-open"), defining: "[data-call-memory-list]" },
  { surface: "voice", name: "memory-error", scene: "voice-memory-error", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-call-memory-status]").scrollIntoViewIfNeeded(), defining: "[data-call-memory-status]" },
  { surface: "voice", name: "tools-empty", scene: "voice-tools-empty", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-tool-add]").scrollIntoViewIfNeeded(), defining: "[data-voice-tools-status]" },
  { surface: "voice", name: "tools-load-error", scene: "voice-tools-error", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-tools-status]").scrollIntoViewIfNeeded(), defining: "[data-voice-tools-status]" },
  { surface: "voice", name: "tools-sign-in", scene: "voice-tools-signin", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-tools-status]").scrollIntoViewIfNeeded(), defining: "[data-voice-tools-status]" },
  { surface: "voice", name: "tools-list", scene: "voice-codex", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-tool-add]").scrollIntoViewIfNeeded(), defining: "[data-voice-tool-add]" },
  /* A tool whose dry run passed is told in words from one still waiting. */
  { surface: "voice", name: "tools-ready-word", scene: "voice-codex", section: "voice", query: "dev=default", steps: async (page) => page.locator("[data-voice-tool-ready]").first().scrollIntoViewIfNeeded(), defining: "[data-voice-tool-ready]" },
  { surface: "voice", name: "popover-tool", scene: "voice-codex", section: "voice", query: "dev=default", steps: async (page) => openDot(page, 'data-voice-tool-server="calendar"'), defining: "[data-settings-dot-popover]" },
  { surface: "voice", name: "tool-pending-secret", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("spotify-needs"), defining: "[data-voice-tool-reference]" },
  { surface: "voice", name: "tool-containment", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("spotify-contained"), defining: "[data-voice-tool-uncontained]" },
  { surface: "voice", name: "tool-passed", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("spotify-passed"), defining: "[data-voice-tool-action='approve']:enabled" },
  { surface: "voice", name: "tool-enabled-filter", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("calendar"), defining: "[data-voice-tool-filter]" },
  { surface: "voice", name: "tool-filter-empty", scene: "voice-codex", section: "voice", query: "dev=default", steps: async (page) => { await toolPage("calendar")(page); await page.locator("[data-voice-tool-filter]").fill("zzzz-no-such-tool"); }, defining: "[data-voice-tool-filter-none]" },
  { surface: "voice", name: "tool-changed", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("notes"), defining: "[data-voice-tool-state='changed']" },
  { surface: "voice", name: "tool-rejected", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("drive"), defining: "[data-voice-tool-state='rejected']" },
  { surface: "voice", name: "tool-refused", scene: "voice-codex", query: "dev=default&refuse=1", section: "voice", steps: async (page) => { await toolPage("calendar")(page); await page.locator("[data-voice-tool-ask]").click(); }, defining: "[data-voice-tools-refused]" },
  { surface: "voice", name: "tool-details", scene: "voice-codex", section: "voice", query: "dev=default", steps: toolPage("spotify-contained"), details: true, defining: "[data-settings-details]" },
  /* Remove on a tool's page: the section again, the list without the tool or its «No tools» line, and the keyboard on it. */
  { surface: "voice", name: "tool-removed", scene: "voice-codex", section: "voice", query: "dev=default", steps: removeTool("drive"), landed: true, defining: "[data-voice-tools-list]", absent: /Reads shared files|Читає спільні файли/ },
  { surface: "voice", name: "tool-removed-last", scene: "voice-tools-one", section: "voice", query: "dev=default", steps: removeTool("drive"), landed: true, defining: "[data-voice-tools-status]" },
  { surface: "voice", name: "details-api", scene: "voice-file", section: "voice", query: "dev=default", details: true, defining: "[data-settings-details]" },
];

/* «Agent mapping» as a page of «Roles and workers» (2026-12-02): the accounts read while it is out, after it failed,
   answered with every engine signed in, and answered with Codex signed out (its banner); the section before the page
   opens and after back; the Accounts page its sign-in opens and the return from it to a lower row; Dictation as a section of its own. Each mapping frame also
   asserts the table fits the window's width (nothing scrolls sideways) and, from 900 px, that every role name takes one
   line. A delayed answer is measured against the loading screen: no row moves or changes height. */
const MAPPING_ROW = "[data-rail-menu-agent-mapping], [data-mobile2-menu-row='agent-mapping']";
const NOT_CONNECTED = /is not connected|не підключено/;
async function noSidewaysScroll(page: Page) {
  const over = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-settings-scroller], [data-mobile2-sheet-body]");
    const table = document.querySelector<HTMLElement>("[data-agent-mapping]");
    if (!scroller) return -1;
    const rows = [...document.querySelectorAll<HTMLElement>("[data-mapping-row]")].map((row) => row.getBoundingClientRect().right - scroller.getBoundingClientRect().right);
    return Math.max(scroller.scrollWidth - scroller.clientWidth, table ? table.scrollWidth - table.clientWidth : 0, ...rows);
  });
  if (over > 1) throw new Error(`the mapping runs ${over.toFixed(1)} px past the window's width`);
  /* No role name ends in an ellipsis: a name wider than its cell takes a second line. */
  const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-mapping-row] [title]")]
    .filter((name) => name.scrollWidth > name.clientWidth + 1).map((name) => name.textContent ?? ""));
  if (cut.length) throw new Error(`role names cut: ${cut.join(" | ")}`);
  const wrapped = await page.evaluate(() => innerWidth < 900 ? [] : [...document.querySelectorAll<HTMLElement>("[data-mapping-row] [title]")].filter((name) => {
    const range = document.createRange();
    range.selectNodeContents(name);
    return new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top))).size > 1;
  }).map((name) => name.textContent ?? ""));
  if (wrapped.length) throw new Error(`role names wrap: ${wrapped.join(" | ")}`);
}
/* Where every line above the rows and every row stands, in the scroller's own coordinates. */
const mappingGeometry = (page: Page) => page.evaluate(() => {
  const scroller = document.querySelector<HTMLElement>("[data-settings-scroller], [data-mobile2-sheet-body]")!;
  const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
  return Object.fromEntries([...scroller.querySelectorAll<HTMLElement>("[data-mapping-legend], [data-mapping-head], [data-mapping-group] > :first-child, [data-mapping-row]")].map((element, index) => {
    const box = element.getBoundingClientRect();
    return [element.getAttribute("data-mapping-row") ?? `line ${index}`, { top: box.top - origin, height: box.height }];
  }));
});
const settled = (page: Page) => page.evaluate(() => document.fonts.ready.then(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
/* The accounts answer while the table is on screen, every engine signed in: nothing above or inside the rows moves. */
const mappingArrive = async (page: Page) => {
  await openMapping(page);
  await page.locator("[data-mapping-accounts='loading']").waitFor();
  await page.locator("[data-mapping-group='rare'] button[aria-expanded]").click();
  await page.evaluate(() => { document.querySelector("[data-settings-scroller], [data-mobile2-sheet-body]")!.scrollTop = 0; });
  await settled(page);
  const before = await mappingGeometry(page);
  await page.evaluate(() => window.dispatchEvent(new Event("mapping-answer")));
  await page.waitForFunction(() => !document.querySelector("[data-mapping-accounts]") && document.querySelector("[data-mapping-headroom]"), undefined, { timeout: 20_000 });
  await settled(page);
  const after = await mappingGeometry(page);
  const moved = Object.entries(before).flatMap(([key, was]) => {
    const now = after[key];
    return !now || Math.abs(now.top - was.top) > 1 || Math.abs(now.height - was.height) > 1 ? [`${key} ${was.top.toFixed(1)}/${was.height.toFixed(1)} -> ${now ? `${now.top.toFixed(1)}/${now.height.toFixed(1)}` : "gone"}`] : [];
  });
  if (!before.builder || !before["issue-reporter"]) throw new Error("the measurement reads no rows");
  if (moved.length) throw new Error(`the answer moved ${moved.length}: ${moved.slice(0, 4).join("; ")}`);
  await noSidewaysScroll(page);
};
/* A stale reading draws nothing on the rows: no headroom, and no danger colour beyond a «very heavy» cost chip. */
const mappingStale = async (page: Page) => {
  await mappingAnswered(page);
  const marks = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-mapping-row] *")]
    .filter((element) => element.matches("[data-mapping-headroom]") || (element.classList.contains("text-danger") && !element.matches("[data-cost-class='very-heavy']")))
    .map((element) => element.textContent ?? ""));
  if (marks.length) throw new Error(`a stale reading draws ${marks.length} marks: ${marks.slice(0, 3).join(" | ")}`);
};
const openMapping = async (page: Page) => {
  const row = page.locator(MAPPING_ROW).first();
  await row.scrollIntoViewIfNeeded();
  const name = (await row.innerText()).trim();
  await row.click();
  await page.locator("[data-header-menu-page='agent-mapping'] [data-agent-mapping]").waitFor();
  /* The row and the page it opens have one name. */
  const title = (await page.locator("[data-settings-back] [data-settings-title]").innerText()).trim();
  if (name !== title) throw new Error(`the row «${name}» opens a page titled «${title}»`);
};
const mappingAnswered = async (page: Page) => {
  await openMapping(page);
  await page.locator("[data-header-menu-page='agent-mapping'] [data-mapping-row='builder']").waitFor();
  await page.waitForFunction(() => !document.querySelector("[data-mapping-accounts]"), undefined, { timeout: 20_000 });
  await noSidewaysScroll(page);
};
/* The sign-in detour from a lower row, by keyboard: the rare group opened, a Codex row's «Sign in», the Accounts page,
   Escape. The mapping must stand at the scroll it was left at, that row's «Sign in» focused and on the screen. */
const mappingReturn = async (page: Page) => {
  await openMapping(page);
  await page.locator("[data-mapping-banner]").waitFor();
  await page.locator("[data-mapping-group='rare'] button[aria-expanded]").click();
  const buttons = page.locator("[data-mapping-row] [data-mapping-connect='codex']");
  const button = buttons.nth(await buttons.count() - 3);
  await button.scrollIntoViewIfNeeded();
  await button.focus();
  const read = () => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-settings-scroller], [data-mobile2-sheet-body]")!;
    const active = document.activeElement as HTMLElement;
    const box = active.getBoundingClientRect(), view = scroller.getBoundingClientRect();
    /* The lines the screen's two edges cut here. */
    const cut: string[] = [];
    const walk = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (!(node.textContent ?? "").trim() || node.parentElement?.closest("option, select")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if ((rect.top < view.top - 0.5 && rect.bottom > view.top + 0.5) || (rect.top < view.bottom - 0.5 && rect.bottom > view.bottom + 0.5)) cut.push((node.textContent ?? "").trim().slice(0, 40));
    }
    return { top: scroller.scrollTop, row: active.closest("[data-mapping-row]")?.getAttribute("data-mapping-row") ?? null, connect: active.getAttribute("data-mapping-connect"), inView: box.top >= view.top - 1 && box.bottom <= view.bottom + 1, cut };
  });
  const before = await read();
  await page.keyboard.press("Enter");
  await page.locator("[data-header-menu-page='mapping-accounts'] [data-onboarding-engine='codex']").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("[data-header-menu-page='agent-mapping'] [data-mapping-banner]").waitFor();
  await page.waitForFunction(() => !document.querySelector("[data-mapping-accounts]"), undefined, { timeout: 20_000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const after = await read();
  if (before.top < 100) throw new Error(`the row left is not below the first screen: scroll ${before.top}`);
  if (after.row !== before.row || after.connect !== "codex" || !after.inView) throw new Error(`back lands on ${JSON.stringify(after)}, left ${JSON.stringify(before)}`);
  /* Back lands at the scroll that was left. Where that screen cut a line, the window lands on the whole rows just above
     it, within one line, as it does wherever it lands mid-scroll. */
  const kept = before.cut.length ? after.top <= before.top + 2 && before.top - after.top <= 24 && !after.cut.length : Math.abs(after.top - before.top) <= 2;
  if (!kept) throw new Error(`back lands at scroll ${after.top} (cuts ${after.cut.join(" | ") || "nothing"}), left at ${before.top} (cut ${before.cut.join(" | ") || "nothing"})`);
  /* The focus ring of that action stays inside its row and off the row's selects: the ring is drawn inside the box on a
     phone, whose 44 px target is the box. */
  const ring = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement;
    const row = active.closest<HTMLElement>("[data-mapping-row]")!;
    const box = active.getBoundingClientRect(), own = row.getBoundingClientRect();
    const border = parseFloat(getComputedStyle(row).borderBottomWidth);
    const spread = getComputedStyle(active).boxShadow.includes("inset") ? 0 : 2;
    const over = [...row.querySelectorAll<HTMLElement>("select, [data-engine-segments]")].filter((control) => {
      const other = control.getBoundingClientRect();
      return other.left < box.right + spread && other.right > box.left - spread && other.top < box.bottom + spread - 0.5 && other.bottom > box.top - spread + 0.5;
    }).length;
    return { top: box.top - spread - own.top, bottom: own.bottom - border - box.bottom - spread, over };
  });
  if (ring.top < -0.5 || ring.bottom < -0.5 || ring.over) throw new Error(`the focus ring leaves its place: ${JSON.stringify(ring)}`);
  await noSidewaysScroll(page);
};
/* The open project's own rows: one written, one ended on a day, the machine's table untouched by either, and one cleared. */
const mappingProject = async (page: Page) => {
  await mappingAnswered(page);
  const scope = (value: string) => page.locator("[data-mapping-scope] select").selectOption(value);
  const model = (row: string) => page.locator(`[data-mapping-row='${row}'] select`).first();
  const machine = await model("reviewer").inputValue();
  await scope("project");
  await page.locator("[data-mapping-scope='project']").waitFor();
  await page.locator("[data-mapping-row='builder']").waitFor();
  if (await page.locator("[data-mapping-own]").count()) throw new Error("a project with no row of its own shows one");
  for (const row of ["reviewer", "builder"]) {
    await page.locator(`[data-mapping-row='${row}'] :is([data-engine-segment='claude'], [data-engine-segment='codex'])[aria-checked='false']`).click();
    await page.locator(`[data-mapping-own='${row}']`).waitFor();
  }
  const written = await model("reviewer").inputValue();
  if (written === machine) throw new Error("the project's row did not change the model");
  const day = "2099-01-31";
  await page.locator("[data-mapping-until='reviewer']").fill(day);
  await page.locator("[data-mapping-until='reviewer']").blur();
  await scope("machine");
  await page.locator("[data-mapping-scope='machine']").waitFor();
  await page.locator("[data-mapping-row='reviewer']").waitFor();
  if (await model("reviewer").inputValue() !== machine || await page.locator("[data-mapping-own]").count()) throw new Error("the project's row reached the table for all projects");
  await scope("project");
  await page.locator("[data-mapping-own='reviewer']").waitFor();
  if (await model("reviewer").inputValue() !== written || await page.locator("[data-mapping-until='reviewer']").inputValue() !== day) throw new Error("the project's row is not what was written");
  await page.locator("[data-mapping-clear='builder']").click();
  await page.locator("[data-mapping-own='builder']").waitFor({ state: "detached" });
  await noSidewaysScroll(page);
};
const MAPPING_FRAMES: SettingsFrame[] = [
  { surface: "window", name: "agent-mapping-section", scene: "mapping-connected", section: "roles", defining: "[data-rail-menu-agent-mapping], [data-mobile2-menu-row='agent-mapping']" },
  { surface: "window", name: "agent-mapping-loading", scene: "mapping-loading", section: "roles", absent: NOT_CONNECTED,
    steps: async (page) => { await openMapping(page); await page.locator("[data-mapping-accounts='loading']").waitFor(); await noSidewaysScroll(page); }, defining: "[data-mapping-accounts='loading']" },
  { surface: "window", name: "agent-mapping-failed", scene: "mapping-failed", section: "roles", absent: NOT_CONNECTED,
    steps: async (page) => { await openMapping(page); await page.locator("[data-mapping-accounts='failed']").waitFor(); await noSidewaysScroll(page); }, defining: "[data-mapping-accounts='failed']" },
  { surface: "window", name: "agent-mapping-connected", scene: "mapping-connected", section: "roles", absent: /is not connected|не підключено|Checking which|Перевіряємо|Couldn't read|Не вдалося прочитати/,
    steps: mappingStale, defining: "[data-header-menu-page='agent-mapping'] [data-mapping-legend]" },
  { surface: "window", name: "agent-mapping-arrive", scene: "mapping-arrive", section: "roles", absent: NOT_CONNECTED,
    steps: mappingArrive, defining: "[data-header-menu-page='agent-mapping'] [data-mapping-legend]" },
  { surface: "window", name: "agent-mapping-codex-absent", scene: "mapping-codex-absent", section: "roles",
    steps: async (page) => { await openMapping(page); await page.locator("[data-mapping-banner]").waitFor(); await noSidewaysScroll(page); }, defining: "[data-mapping-banner]" },
  /* The banner is withheld while the reading behind it is stale: the same Codex sign-out as the frame above, with Claude's
     quota reading stale. The rows still say Codex is not connected, and the way to connect it stays on them. */
  { surface: "window", name: "agent-mapping-stale-no-banner", scene: "mapping-codex-absent-stale", section: "roles",
    steps: async (page) => { await mappingAnswered(page); if (await page.locator("[data-mapping-banner], [data-mapping-move]").count()) throw new Error("the banner is offered on a stale reading"); await page.locator("[data-mapping-row] [data-mapping-connect='codex']").first().waitFor(); },
    defining: "[data-header-menu-page='agent-mapping'] [data-mapping-legend]" },
  /* A row moves onto Antigravity only after the person confirms: the step names the row and Gemini, takes the focus on
     «Keep as is», and writes nothing until «Move to Gemini». */
  { surface: "window", name: "agent-mapping-antigravity-confirm", scene: "mapping-connected", section: "roles",
    steps: async (page) => {
      await mappingAnswered(page);
      await page.locator("[data-mapping-row='builder'] [data-engine-segment='antigravity']").click();
      const confirm = page.locator("[data-mapping-agy-confirm]");
      await confirm.waitFor();
      await confirm.scrollIntoViewIfNeeded();
      if (!(await page.locator("[data-mapping-agy-no]").evaluate((node) => node === document.activeElement))) throw new Error("Keep as is does not hold the focus");
      if ((await page.locator("[data-mapping-agy-rows]").innerText()).trim().length < 12) throw new Error("the confirmation names no row");
      await noSidewaysScroll(page);
    }, defining: "[data-mapping-agy-confirm]" },
  /* A project's own row says so, names what all projects run, and carries its last day and the way back. */
  { surface: "window", name: "agent-mapping-project", scene: "mapping-connected", section: "roles", absent: NOT_CONNECTED, steps: mappingProject, defining: "[data-mapping-own='reviewer']" },
  { surface: "window", name: "agent-mapping-back", scene: "mapping-connected", section: "roles", landed: true,
    steps: async (page) => { await mappingAnswered(page); await page.locator("[data-settings-back]").click(); await page.locator("[data-header-menu-page='roles']").waitFor(); },
    defining: "[data-rail-menu-agent-mapping], [data-mobile2-menu-row='agent-mapping']" },
  { surface: "window", name: "agent-mapping-accounts", scene: "mapping-codex-absent", section: "roles",
    steps: async (page) => { await openMapping(page); await page.locator("[data-mapping-banner-connect='codex']").click(); await page.locator("[data-header-menu-page='mapping-accounts']").waitFor(); },
    defining: "[data-header-menu-page='mapping-accounts'] [data-onboarding-engine='codex']" },
  { surface: "window", name: "agent-mapping-return", scene: "mapping-codex-absent", section: "roles", steps: mappingReturn,
    defining: "[data-mapping-row] [data-mapping-connect='codex']:focus" },
  { surface: "window", name: "agent-mapping-dictation", scene: "mapping-connected", section: "dictation", defining: "[data-header-menu-page='dictation'] [data-onboarding-voice]" },
];

/** The agent mapping's frames, in both languages, light and dark, at the window's widths: `out` gets each frame and `readings.json`. */
export async function captureAgentMappingFrames(browser: Browser, base: string, out: string, phone: boolean) {
  const only = (process.env.LLV_AGENT_MAPPING_ONLY ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  /* The phone at 390 px; the landscape sheet keeps the guide's own desktop recipes for these hosted steps, as the plan's
     frames do. The desktop adds a width between each named pair: 1200, and 700, where the rows are cards. */
  return captureSettingsWindowFrames(browser, base, out, phone, (key) => (!phone || key.includes("-phone-")) && (!only.length || only.some((part) => key.includes(part))), MAPPING_FRAMES,
    phone ? ["phone"] : ["desktop", "wide", "short", "mid", "narrow"]);
}

const SETTINGS_COMBOS = [
  { lang: "uk", theme: "light" }, { lang: "en", theme: "dark" }, { lang: "en", theme: "light" }, { lang: "uk", theme: "dark" },
] as const;
/* A landscape phone is short: the sheet opens there too (MOBILE_LAYOUT_QUERY), with the sheet's 44 px targets. */
const SETTINGS_DEVICES = { desktop: { width: 1440, height: 900 }, wide: { width: 1200, height: 800 }, mid: { width: 900, height: 800 }, short: { width: 1000, height: 700 }, narrow: { width: 700, height: 700 }, phone: { width: 390, height: 844 }, landscape: { width: 844, height: 390 } } as const;

/** Measures the open surface: the brief's §5 numbers, the rules of a settings surface, and what a person would see cut. */
function readSettingsSurface(args: { phone: boolean; defining: string | null; absent: string | null; landed: boolean }) {
  const { phone, defining, absent, landed } = args;
  const failures: string[] = [];
  const surface = document.querySelector<HTMLElement>("[data-settings-window], [data-mobile2-sheet='settings']");
  if (!surface) return { failures: ["no settings surface"], end: null, scrolls: false };
  const scroller = surface.querySelector<HTMLElement>("[data-settings-scroller], [data-mobile2-sheet-body]")!;
  const vw = innerWidth, vh = innerHeight;
  const inView = (r: DOMRect) => r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= vw + 0.5 && r.top >= -0.5 && r.bottom <= vh + 0.5;
  /* The title and × stay on screen. */
  const close = surface.querySelector<HTMLElement>("[data-settings-close], [data-mobile2-close]");
  if (!close || !inView(close.getBoundingClientRect())) failures.push("close is off the screen");
  /* Nothing lies over the window: a press on its × reaches it. */
  else {
    const box = close.getBoundingClientRect();
    if (!surface.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) failures.push("the window is covered");
  }
  /* The defining element is on the first screen or scrolled whole. */
  if (defining) {
    const element = document.querySelector<HTMLElement>(defining);
    /* Its top and bottom are read from its text where it has any, so a padding above the first line is no cut line; its sides
       from its box, since a truncated line's range runs past the clip. */
    const textBox = (target: HTMLElement): DOMRect => {
      const rects: DOMRect[] = [];
      const walk = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (!(node.textContent ?? "").trim() || node.parentElement?.closest("option, select")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0));
      }
      const own = target.getBoundingClientRect();
      if (!rects.length) return own;
      const top = Math.min(...rects.map((rect) => rect.top));
      return new DOMRect(own.left, top, own.width, Math.max(...rects.map((rect) => rect.bottom)) - top);
    };
    const box = element ? textBox(element) : undefined;
    const scrollerBox = scroller.getBoundingClientRect();
    /* One about as tall as the scroller (a short landscape sheet) cannot stand whole, since the end of the scroll starts on a row's
       top and keeps up to 64 px under the last row: its start or its end is on the screen, or it fills it. */
    const tall = scroller.contains(element!) && box !== undefined && box.height > scrollerBox.height - 64;
    const fills = tall && box!.top <= scrollerBox.top + 1 && box!.bottom >= scrollerBox.bottom - 1;
    const starts = tall && ((box!.top >= scrollerBox.top - 1 && box!.top < scrollerBox.bottom - 16) || (box!.bottom <= scrollerBox.bottom + 1 && box!.bottom > scrollerBox.top + 16));
    if (!box) failures.push(`defining element missing: ${defining}`);
    else if (tall ? !(fills || starts) || box.left < -0.5 || box.right > vw + 0.5 : !inView(box) || (scroller.contains(element!) && (box.top < scrollerBox.top - 1 || box.bottom > scrollerBox.bottom + 1))) failures.push(`defining element not in view: ${defining} at ${Math.round(box.top)}-${Math.round(box.bottom)}, scroller ${Math.round(scrollerBox.top)}-${Math.round(scrollerBox.bottom)}`);
  }
  /* No bordered box in the surface's flow beyond its controls, and no control inside a control. */
  for (const element of scroller.querySelectorAll<HTMLElement>("*")) {
    if (element.matches("[data-keys-menu][role=menu]")) continue;
    /* The mapping's engine segments are one control: their frame is the control's own face. */
    if (element.closest("button, select, input, textarea, a, [data-engine-segments], [data-settings-choice-face], [data-memory-page], [data-header-menu-workers]")) continue;
    const style = getComputedStyle(element);
    if (["Top", "Right", "Bottom", "Left"].every((side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0) && element.getBoundingClientRect().height > 44) failures.push(`bordered box: ${element.tagName} ${element.className}`);
  }
  if (surface.querySelector("button button, button a, a button, button input, button select, label button")) failures.push("a control inside a control");
  /* Text is never cut sideways, and no line stands apart from its name. */
  const ranges: { text: string; rects: DOMRect[]; face: boolean }[] = [];
  const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.textContent ?? "").trim() || node.parentElement?.closest("option, select")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    /* A select's face truncates as a native select does; the row's own line names the device whole. */
    ranges.push({ text: (node.textContent ?? "").trim().slice(0, 48), rects: [...range.getClientRects()], face: Boolean(node.parentElement?.closest("[data-settings-choice-face], .truncate")) });
  }
  const scrollerBox = scroller.getBoundingClientRect();
  for (const { text, rects, face } of ranges) if (!face) for (const rect of rects) if (rect.right > scrollerBox.right + 0.5 || rect.left < scrollerBox.left - 0.5) failures.push(`cut sideways: ${text}`);
  /* In the window a select's chosen value reads whole: its text fits inside the face beside the native arrow. */
  if (!phone) {
    const context = document.createElement("canvas").getContext("2d")!;
    for (const select of scroller.querySelectorAll<HTMLSelectElement>("[data-settings-row='choice'] select")) {
      const text = select.selectedOptions[0]?.textContent ?? "";
      const style = getComputedStyle(select);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
      const needs = context.measureText(text).width;
      if (needs > room) failures.push(`select cuts its value: ${text.slice(0, 48)} needs ${Math.ceil(needs)} px, has ${Math.floor(room)}`);
    }
  }
  /* A landscape phone's wide select reads the device whole. */
  if (phone && vw > vh) for (const face of scroller.querySelectorAll<HTMLElement>("[data-voice-device] [data-settings-choice-face]")) if (face.scrollWidth > face.clientWidth) failures.push(`device select cuts: ${face.textContent}`);
  /* A select drawn over its face stays invisible, disabled or not: the face alone shows the value once. */
  for (const select of scroller.querySelectorAll<HTMLSelectElement>("[data-settings-choice-face]")) {
    const native = select.parentElement?.querySelector("select");
    if (native && getComputedStyle(native).opacity !== "0") failures.push(`native select is painted over its face (opacity ${getComputedStyle(native).opacity}): ${select.textContent}`);
  }
  /* A hint's lines keep the muted line's step, whatever stands inline in them: a link does not grow its line. */
  for (const hint of scroller.querySelectorAll<HTMLElement>("[data-voice-device-hint]")) {
    const tops: number[] = [];
    const lineWalk = document.createTreeWalker(hint, NodeFilter.SHOW_TEXT);
    for (let node = lineWalk.nextNode(); node; node = lineWalk.nextNode()) {
      if (!(node.textContent ?? "").trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0 && !tops.some((top) => Math.abs(top - rect.top) < 2)) tops.push(rect.top);
    }
    tops.sort((a, b) => a - b);
    for (let index = 1; index < tops.length; index += 1) if (tops[index] - tops[index - 1] > 18.5) failures.push(`hint line step ${(tops[index] - tops[index - 1]).toFixed(1)} px: ${hint.getAttribute("data-voice-device-hint")}`);
  }
  /* A name field and its Save button beside a select wear that select's height and type. */
  for (const report of scroller.querySelectorAll<HTMLElement>("[data-telegram-project-report]")) {
    const face = report.querySelector<HTMLElement>("[data-settings-choice-face]")?.parentElement;
    if (!phone || !face) continue;
    const reference = face.getBoundingClientRect().height;
    const field = report.querySelector<HTMLElement>("form [data-settings-field-face]");
    if (field && Math.abs(field.getBoundingClientRect().height - reference) > 2) failures.push(`reports field ${field.getBoundingClientRect().height} px beside a select ${reference} px`);
    const save = report.querySelector<HTMLElement>("form [data-settings-button-face]");
    if (save && Math.abs(save.getBoundingClientRect().height - reference) > 2) failures.push(`reports Save ${save.getBoundingClientRect().height} px beside a select ${reference} px`);
    const faceSize = parseFloat(getComputedStyle(face).fontSize);
    if (save && Math.abs(parseFloat(getComputedStyle(save).fontSize) - faceSize) > 0.5) failures.push(`reports Save type ${getComputedStyle(save).fontSize} beside a select's ${faceSize}px`);
  }
  /* A chat page's field and select wear one height, and what stands under a field is the field's own. */
  const field = scroller.querySelector<HTMLElement>("[data-settings-field-face]");
  const choice = scroller.querySelector<HTMLElement>("[data-settings-row='choice'] [data-settings-choice-face]")?.parentElement;
  if (field && choice && Math.abs(field.getBoundingClientRect().height - choice.getBoundingClientRect().height) > 2) failures.push(`field ${field.getBoundingClientRect().height} px beside a select ${choice.getBoundingClientRect().height} px`);
  if (scroller.querySelector("[data-telegram-chat-page] [data-settings-row='field'] + [data-settings-row='text']")) failures.push("a line stands under the alias as its hint");
  /* The reset's words stay with its date. */
  for (const reset of scroller.querySelectorAll<HTMLElement>("[data-plan-reset]")) if (new Set([...reset.getClientRects()].map((rect) => Math.round(rect.top))).size > 1) failures.push(`plan reset splits: ${reset.textContent}`);
  if (scroller.querySelector("[data-voice-companion-settings]") && /·\s\d+:\d{2}/.test(scroller.innerText)) failures.push("a duration reads as a clock time");
  /* The cap once on its row, and one red line at the cap. */
  const capRow = scroller.querySelector<HTMLElement>("[data-voice-companion-cap-row]");
  if (capRow && (capRow.innerText.match(/\$20\.00/g) ?? []).length > 1) failures.push("the cap reads twice on its row");
  const capPage = scroller.querySelector<HTMLElement>("[data-voice-companion-cap]");
  if (capPage && capPage.querySelectorAll(".text-danger, [style*='danger']").length > 1) failures.push("two red lines on the cap page");
  /* One main action in the held state. */
  const heldKey = scroller.querySelector<HTMLElement>("[data-voice-companion-held-key]");
  const stay = scroller.querySelector<HTMLElement>("[data-voice-companion-stay]");
  if (heldKey && stay && getComputedStyle(heldKey).backgroundColor === getComputedStyle(stay).backgroundColor) failures.push("the held state's two actions look alike");
  /* Neighbouring tool states differ in words. */
  const ready = scroller.querySelector("[data-voice-tool-ready]")?.textContent;
  const waiting = scroller.querySelector("[data-voice-tool-state='pending']:not([data-voice-tool-ready])")?.textContent;
  if (ready && ready === waiting) failures.push("a passed tool and a waiting one read alike");
  /* A literal breaks only between its parts. */
  for (const part of scroller.querySelectorAll<HTMLElement>("[data-settings-literal] > span.whitespace-nowrap")) {
    const tops = new Set([...part.getClientRects()].map((rect) => Math.round(rect.top)));
    if (tops.size > 1) failures.push(`literal part broken: ${part.textContent}`);
  }
  /* The first screen and the end of the scroll fall between lines. */
  const cutByEdge = () => {
    const box = scroller.getBoundingClientRect();
    const cut: string[] = [];
    const walk = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      if (!(node.textContent ?? "").trim() || node.parentElement?.closest("option, select, [data-settings-dot-popover]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if ((rect.top < box.top - 0.5 && rect.bottom > box.top + 0.5) || (rect.top < box.bottom - 0.5 && rect.bottom > box.bottom + 0.5)) cut.push((node.textContent ?? "").trim().slice(0, 40));
    }
    return [...new Set(cut)];
  };
  const held = scroller.scrollTop;
  if (landed) for (const text of cutByEdge()) failures.push(`where it landed cuts: ${text}`);
  scroller.scrollTop = 0;
  for (const text of cutByEdge()) failures.push(`first screen cuts: ${text}`);
  const scrolls = scroller.scrollHeight > scroller.clientHeight + 1;
  /* While more follows, the hairline stands above the window's own edge; a landscape phone keeps no wide blank band under it. */
  if (scrolls) {
    const band = Math.min(surface.getBoundingClientRect().bottom, vh) - scroller.getBoundingClientRect().bottom;
    if (band < (phone && vw > vh ? 3.5 : 8)) failures.push(`hairline ${band.toFixed(1)} px above the window's edge`);
    if (phone && vw > vh && band >= 48) failures.push(`blank band of ${Math.round(band)} px under the first screen`);
  }
  scroller.scrollTop = scroller.scrollHeight;
  for (const text of cutByEdge()) failures.push(`end of scroll cuts: ${text}`);
  /* The foot under the last text at the end of a surface. */
  let lastBottom = 0;
  const foot = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  for (let node = foot.nextNode(); node; node = foot.nextNode()) {
    if (!(node.textContent ?? "").trim() || node.parentElement?.closest("option, select")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) lastBottom = Math.max(lastBottom, rect.bottom);
  }
  const under = scroller.getBoundingClientRect().bottom - lastBottom;
  const details = scroller.querySelector("[data-settings-details]");
  if (details && under < 16 - 0.5 && scroller.scrollHeight > scroller.clientHeight) failures.push(`foot under open Details is ${under.toFixed(1)} px`);
  /* One right edge at 390: a switch's track, a select's face, a chevron. */
  if (phone) {
    const edges = new Set<number>();
    for (const track of scroller.querySelectorAll<HTMLElement>("[data-settings-row='switch'] [role=switch] > span")) edges.add(Math.round(track.getBoundingClientRect().right));
    for (const face of scroller.querySelectorAll<HTMLElement>("[data-settings-row='choice'] select")) edges.add(Math.round(face.getBoundingClientRect().right));
    for (const chevron of scroller.querySelectorAll<SVGElement>("[data-settings-chevron]")) edges.add(Math.round(chevron.getBoundingClientRect().right));
    const list = [...edges];
    if (list.length && Math.max(...list) - Math.min(...list) > 1) failures.push(`right edges differ: ${list.join(",")}`);
    /* A 44 px target for each control, read from the point a thumb lands on. */
    scroller.scrollTop = held;
    for (const control of surface.querySelectorAll<HTMLElement>("button, select, input")) {
      /* A radio's target is the label it sits in. */
      const box = (control.matches("input[type=radio]") ? control.closest("label") ?? control : control).getBoundingClientRect();
      /* Keys, Memory and the worker limit are hosted unchanged, with their own recipes. */
      if (box.width === 0 || control.closest("[data-keys-page], [data-memory-page], [data-telegram-add-chat], [data-header-menu-workers]")) continue;
      if (box.height < 43.5 || (box.width < 43.5 && !control.matches("input"))) {
        /* A button may draw a smaller face over a 44 px target (a pseudo-element around it): the target is proven from the points a thumb lands on, 44 by 44 around its centre. */
        let missed = "";
        if (control.matches("button")) {
          control.scrollIntoView({ block: "center" });
          const now = control.getBoundingClientRect();
          const cx = now.left + now.width / 2, cy = now.top + now.height / 2;
          const reach = (dx: number, dy: number) => { let n = 0; while (n < 40 && control.contains(document.elementFromPoint(cx + dx * (n + 1), cy + dy * (n + 1)))) n += 1; return n; };
          const tall = reach(0, -1) + reach(0, 1) + 1, wide = reach(-1, 0) + reach(1, 0) + 1;
          if (tall < 43.5 || wide < 43.5) missed = ` (a thumb reaches it over ${tall}x${wide} px)`;
        } else missed = " ";
        if (missed) failures.push(`target ${Math.round(box.width)}x${Math.round(box.height)}: ${control.getAttribute("aria-label") ?? control.textContent?.slice(0, 30)}${missed}`);
      }
    }
    scroller.scrollTop = held;
    for (const dot of surface.querySelectorAll<HTMLElement>("[data-settings-dot]")) {
      const box = dot.getBoundingClientRect();
      const scrollBox = scroller.getBoundingClientRect();
      if (box.top < scrollBox.top || box.bottom > scrollBox.bottom) continue;
      /* Three pixels in from each corner, inside the button's rounding. */
      for (const [x, y] of [[box.left + 3, box.top + 3], [box.right - 3, box.top + 3], [box.left + 3, box.bottom - 3], [box.right - 3, box.bottom - 3]]) {
        const hit = document.elementFromPoint(x, y);
        /* An open popover may lie over a target's corners: the glyph stays pressable, and a press outside it closes it. */
        if (!dot.contains(hit) && !hit?.closest("[data-settings-dot-popover]")) failures.push(`dot's target covered at ${Math.round(x)},${Math.round(y)} by ${hit?.tagName} ${hit?.getAttribute("class")?.slice(0, 60)}`);
      }
    }
  }
  scroller.scrollTop = held;
  /* The popover stays inside the window and leaves its dot in view. */
  const popover = document.querySelector<HTMLElement>("[data-settings-dot-popover]");
  if (popover) {
    const box = popover.getBoundingClientRect();
    if (!inView(box)) failures.push("popover leaves the window");
    const own = document.querySelector<HTMLElement>("[data-settings-dot][aria-expanded=true]")?.closest<HTMLElement>("[data-settings-unit]");
    const ownBox = own?.getBoundingClientRect();
    /* Wider than its 240 px only to lie over its own row's muted line. */
    if (box.width > 241 && !(ownBox && box.left >= ownBox.left && box.right <= ownBox.right)) failures.push(`popover is ${Math.round(box.width)} px wide`);
    const lines = new Set<number>();
    for (const node of popover.childNodes) { const range = document.createRange(); range.selectNodeContents(node); for (const rect of range.getClientRects()) lines.add(Math.round(rect.top)); }
    if (lines.size > 2) failures.push(`popover takes ${lines.size} lines`);
    const background = getComputedStyle(popover).backgroundColor;
    if (/rgba\(.*, 0\)|transparent/.test(background)) failures.push("popover is not opaque");
    /* It covers no words of another row, and of its own row a line whole or not at all. */
    const under: string[] = [];
    const cutWords: string[] = [];
    if (own) {
      const ownWords = document.createTreeWalker(own, NodeFilter.SHOW_TEXT);
      for (let node = ownWords.nextNode(); node; node = ownWords.nextNode()) {
        if (!(node.textContent ?? "").trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          const touches = rect.width > 0 && rect.left < box.right - 0.5 && rect.right > box.left + 0.5 && rect.top < box.bottom - 0.5 && rect.bottom > box.top + 0.5;
          const whole = rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5;
          if (touches && !whole) cutWords.push((node.textContent ?? "").trim().slice(0, 40));
        }
      }
    }
    if (cutWords.length) failures.push(`popover leaves a fragment of its own row: ${[...new Set(cutWords)].join(" | ")}`);
    /* It says what the row does not. */
    const word = own?.querySelector("[data-settings-row-value]")?.textContent?.trim().toLowerCase();
    if (word && (popover.textContent ?? "").toLowerCase().includes(word)) failures.push(`popover repeats its row's word: ${word}`);
    const words = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      if (!(node.textContent ?? "").trim() || own?.contains(node) || node.parentElement?.closest("option, select")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0 && rect.left < box.right - 0.5 && rect.right > box.left + 0.5 && rect.top < box.bottom - 0.5 && rect.bottom > box.top + 0.5) under.push((node.textContent ?? "").trim().slice(0, 40));
    }
    if (under.length) failures.push(`popover covers another row's words: ${[...new Set(under)].join(" | ")}`);
  }
  /* What a page must not mention. */
  if (absent) {
    const pattern = new RegExp(absent, "i");
    const text = scroller.innerText ?? "";
    const hit = text.match(pattern);
    if (hit) failures.push(`mentions "${text.slice(Math.max(0, hit.index! - 40), hit.index! + 40)}"`);
  }
  return { failures: [...new Set(failures)], end: under, scrolls };
}

/* A page opened at a public address: the fixture's own bytes, answered for a name that is not loopback. */
const REMOTE_ORIGIN = "https://delegatus.example.net";

export async function captureSettingsWindowFrames(browser: Browser, base: string, out: string, phone: boolean,
  only?: (frame: string) => boolean, frames = SETTINGS_FRAMES,
  devices: (keyof typeof SETTINGS_DEVICES)[] = phone ? ["phone", "landscape"] : ["desktop", "mid", "short"]) {
  fs.mkdirSync(out, { recursive: true });
  const jobs: { frame: SettingsFrame; device: keyof typeof SETTINGS_DEVICES; lang: "en" | "uk"; theme: "light" | "dark"; key: string }[] = [];
  for (const device of devices) for (const { lang, theme } of SETTINGS_COMBOS) for (const frame of frames) {
    /* Every state in all four combinations at the named widths; the between and short heights read in two, at rest and with Details open. */
    const key = `${frame.surface}-${device}-${frame.name}-${lang}-${theme}`;
    if (only && !only(key)) continue;
    jobs.push({ frame, device, lang, theme, key });
  }
  const readings: { key: string; failures: string[]; end: number | null; scrolls: boolean; frames: string[] }[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const job = jobs[next++];
      if (!job) return;
      const { frame, device, lang, theme, key } = job;
      const origin = frame.remote ? REMOTE_ORIGIN : new URL(base).origin;
      const url = `${origin}${new URL(base).pathname}?settings=${frame.scene}${frame.query ? `&${frame.query}` : ""}#p=atlas`;
      const context = await browser.newContext({ viewport: SETTINGS_DEVICES[device], colorScheme: theme, reducedMotion: "reduce", ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      const reading: (typeof readings)[number] = { key, failures: [], end: null, scrolls: false, frames: [] };
      try {
        await context.addInitScript(({ lang, theme }) => { localStorage.setItem("llv_lang", lang); localStorage.setItem("llv_theme", theme); }, { lang, theme });
        await context.addInitScript(stubVoiceDevicesForSettings);
        if (frame.remote) await context.route(`${REMOTE_ORIGIN}/**`, async (route) => {
          const asked = new URL(route.request().url());
          await route.fulfill({ response: await route.fetch({ url: `${new URL(base).origin}${asked.pathname}${asked.search}` }) });
        });
        const page = await context.newPage();
        page.on("pageerror", (error) => reading.failures.push(`page error: ${error.message}`));
        await page.goto(url);
        await page.locator(phone ? '[data-mobile2-open="menu"]' : "[data-rail-menu]").first().waitFor({ timeout: 120_000 });
        if (frame.section) {
          await page.evaluate((section) => window.dispatchEvent(new CustomEvent("delegatus:open-settings-window", { detail: { section } })), frame.section);
          await page.locator("[data-settings-window], [data-mobile2-sheet='settings']").waitFor();
        }
        if (frame.details) {
          const toggle = page.locator("[data-settings-details-toggle]").last();
          await toggle.scrollIntoViewIfNeeded();
          await toggle.click();
          await page.locator("[data-settings-details]").waitFor();
          await page.evaluate(() => { const scroller = document.querySelector("[data-settings-scroller], [data-mobile2-sheet-body]"); if (scroller) scroller.scrollTop = scroller.scrollHeight; });
        }
        if (frame.steps) await frame.steps(page, phone);
        if (frame.defining) await page.locator(frame.defining).first().waitFor({ timeout: 20_000 }).catch(() => reading.failures.push(`never appeared: ${frame.defining}`));
        await page.evaluate(() => document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
        /* The fold's own height moved the scroller's end, and the whole-rows fit can answer after the first scroll: the frame reads the end as it settled. */
        if (frame.details) await page.evaluate(() => { const scroller = document.querySelector("[data-settings-scroller], [data-mobile2-sheet-body]"); if (scroller) scroller.scrollTop = scroller.scrollHeight; });
        /* A defining element below the first screen is scrolled whole, as the person pressing its row sees it; where the
           window scrolled itself, the frame reads the screen it landed on. */
        if (frame.defining && !frame.details && !frame.landed) await page.locator(frame.defining).first().scrollIntoViewIfNeeded().catch(() => undefined);
        const read = await page.evaluate(readSettingsSurface, { phone, defining: frame.defining ?? null, absent: frame.absent?.source ?? null, landed: frame.landed === true });
        reading.failures.push(...read.failures);
        reading.end = read.end;
        reading.scrolls = read.scrolls;
        await page.screenshot({ path: path.join(out, `${key}.png`) });
        reading.frames.push(`${key}.png`);
        /* Scrolled to its end, the page's last screen. */
        if (read.scrolls && !frame.details && !page.isClosed()) {
          await page.evaluate(() => { const scroller = document.querySelector("[data-settings-scroller], [data-mobile2-sheet-body]"); if (scroller) scroller.scrollTop = scroller.scrollHeight; });
          await page.screenshot({ path: path.join(out, `${key}-end.png`) });
          reading.frames.push(`${key}-end.png`);
        }
      } catch (error) {
        reading.failures.push(`driver: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      } finally {
        await context.close();
      }
      readings.push(reading);
    }
  };
  await Promise.all(Array.from({ length: Number(process.env.LLV_SETTINGS_WINDOW_PAGES ?? 4) }, worker));
  readings.sort((a, b) => a.key.localeCompare(b.key));
  const failures = readings.flatMap((reading) => reading.failures.map((failure) => `${reading.key}: ${failure}`));
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2));
  /* The record: how many frames were read, what failed, and the shallowest foot under an open «Details». */
  const feet = readings.filter((reading) => reading.key.includes("details") && reading.scrolls && reading.end !== null).map((reading) => reading.end!);
  if (frames === SETTINGS_FRAMES) fs.mkdirSync("evidence/settings-window", { recursive: true });
  if (frames === SETTINGS_FRAMES) fs.writeFileSync(`evidence/settings-window/${phone ? "phone" : "desktop"}.json`, `${JSON.stringify({ driver: phone ? "src/components/mobile/issue1671Evidence.browser.test.tsx" : "src/components/kanban/kanbanBoard.browser.test.tsx", states: frames.length, frames: readings.flatMap((reading) => reading.frames).length, readings: readings.length, failures, shallowestFootUnderDetails: feet.length ? Math.min(...feet) : null }, null, 2)}\n`);
  return { readings, failures };
}

/** `LLV_SETTINGS_WINDOW_ONLY=<substring,…>` reruns a subset of the states. */
export async function captureChatGPTPlanFrames(phone: boolean) {
  const subset = (process.env.LLV_SETTINGS_WINDOW_ONLY ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const frames = PLAN_FRAMES.filter((frame) => !subset.length || subset.some((part) => frame.name.includes(part)));
  const out = path.join(process.env.LLV_EVIDENCE_DIR ?? ".artifacts", "chatgpt-plan", phone ? "phone" : "desktop");
  fs.mkdirSync(out, { recursive: true });
  const server = await serveEvidenceFixture(out);
  const sockets = ownedBrowserSocketEnvironment();
  try {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN, env: sockets.env,
      args: ["--no-sandbox", "--disable-dev-shm-usage"], ignoreDefaultArgs: ["--hide-scrollbars"] });
    try {
      const { readings, failures } = await captureSettingsWindowFrames(browser, server.base, out, phone,
        frame => phone ? frame.includes("-phone-") : frame.includes("-desktop-") || frame.includes("-mid-"), frames);
      expect(readings).toHaveLength(frames.length * (phone ? 4 : 8));
      expect(failures).toEqual([]);
    } finally { await browser.close(); }
  } finally { sockets.close(); server.stop(); }
}

/** The setup states the evidence fixture draws, and what each must read. */
const SETUP_STATES = ["passed", "passed-empty", "failed", "stopped", "running", "long", "switch"] as const;

/** Production setup hosts: one line per shown setup, each state in its own words. */
export async function captureProjectSetupHosts(browser: Browser, base: string, out: string,
  hosts: readonly ("stages" | "mobile")[], windows: readonly { width: number; height: number }[]) {
  const readings: unknown[] = [];
  for (const host of hosts) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const { width, height } of windows) for (const state of SETUP_STATES) {
    const phone = host === "mobile";
    const { context, page, pageErrors } = await openFixture(browser,
      `${base}?case=project-setup&host=${host}&state=${state}&lang=${lang}`, { width, height }, theme, lang, "reduce", phone);
    const where = `${host}/${lang}/${theme}/${width}x${height}/${state}`;
    try {
      const results = page.locator("[data-stage-setup]");
      await results.first().waitFor();
      /* The stage sheet opens on the last attempt (the passed retry) and its
         chooser switches to the failed one; the phone shows the lane's latest setup only. */
      const views: { attempt: number; kind: string }[] = state === "switch"
        ? phone ? [{ attempt: 2, kind: "passed" }] : [{ attempt: 2, kind: "passed" }, { attempt: 1, kind: "failed" }]
        : [{ attempt: 1, kind: state }];
      for (const view of views) {
        if (state === "switch" && !phone) {
          await page.locator(`.attempts [data-attempt="${view.attempt}"]`).click();
          await page.locator(`.attempts [data-attempt="${view.attempt}"][aria-pressed="true"]`).waitFor();
        }
        if (await results.count() !== 1) throw new Error(`${where}: expected one setup result, saw ${await results.count()}`);
        const result = results.first();
        const summary = result.locator("summary");
        const words = (await summary.innerText()).trim();
        const expected = view.kind === "failed" ? translate(lang, "projectSetup.failedExit", { code: 7 })
          : view.kind === "long" ? translate(lang, "projectSetup.failedExit", { code: 1 })
          : view.kind === "stopped" ? translate(lang, "projectSetup.failed")
          : view.kind === "running" ? translate(lang, "projectSetup.running") : translate(lang, "projectSetup.passed");
        if (words !== expected) throw new Error(`${where}: summary "${words}", expected "${expected}"`);
        const opens = ["failed", "stopped", "long"].includes(view.kind);
        if ((await result.locator("details").getAttribute("open") !== null) !== opens) throw new Error(`${where}: ${opens ? "failure opens" : "line stays closed"}`);
        /* The defining line is on the first screen, before any scroll. */
        const firstScreen = await summary.evaluate(element => { const box = element.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight && window.scrollY === 0; });
        if (!firstScreen) throw new Error(`${where}: setup line is not on the first screen`);
        const summaryHeight = await summary.evaluate(element => element.getBoundingClientRect().height);
        if (phone && summaryHeight < 44) throw new Error(`${where}: summary target ${summaryHeight}px`);
        const shot = async (suffix: string) => {
          const frame = `${host}-${lang}-${theme}-${width}x${height}-${state}${views.length > 1 ? `-attempt-${view.attempt}` : ""}${suffix}.png`;
          await page.screenshot({ path: path.join(out, frame) });
          return frame;
        };
        const frames = [await shot("")];
        if (!opens) {
          await summary.click();
          await result.locator("details[open]").waitFor();
        }
        const body = await result.locator("details").innerText();
        const must = ["$ sh scripts/setup.sh", translate(lang, "projectSetup.inDir", { dir: "web" }),
          ...view.kind === "failed" ? ["Dependency unavailable", "pnpm: exited with code 7"]
            : view.kind === "stopped" ? ["setup timed out after 180 seconds"]
            : view.kind === "long" ? ["chunk-a1b2c3d4e5f6chunk"]
            : view.kind === "passed" ? ["Workspace ready"]
            : view.kind === "passed-empty" ? [translate(lang, "projectSetup.noOutput")] : []];
        for (const text of must) if (!body.includes(text)) throw new Error(`${where}: missing "${text}"`);
        /* The tail ends where the stored output ends. */
        const tail = await result.locator("pre").last().evaluate(element => element.textContent ?? "").catch(() => "");
        const last = view.kind === "failed" ? "pnpm: exited with code 7" : view.kind === "stopped" ? "setup timed out after 180 seconds" : view.kind === "long" ? "…" : view.kind === "passed" ? "Workspace ready" : "";
        if (!tail.trimEnd().endsWith(last)) throw new Error(`${where}: tail ends "${tail.slice(-40)}"`);
        /* Every word is whole in the window. Output the setup's own scroller
           holds out of view is not cut: no line straddles its edges, and it
           reaches both its first and its last line. The pane around it
           overflows nothing, so the conversation below stays in view. */
        const geometry = await result.evaluate((element, kind) => {
          const clipped: string[] = [], covered: string[] = [], scrolled: string[] = [];
          const body = element.querySelector<HTMLElement>("[data-stage-setup-body]");
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (!node.textContent?.trim()) continue;
            const range = document.createRange(); range.selectNodeContents(node);
            for (const rect of range.getClientRects()) {
              let left = 0, top = 0, right = innerWidth, bottom = innerHeight, own = false;
              for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
                const ownScroller = parent === body;
                if (/hidden|auto|scroll|clip/.test(style.overflowX)) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
                if (/hidden|auto|scroll|clip/.test(style.overflowY)) {
                  if (ownScroller && (rect.bottom <= box.top + 1 || rect.top >= box.bottom - 1)) own = true;
                  top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom);
                }
              }
              if (rect.bottom < 0 || rect.top > innerHeight) continue;
              if (own) { scrolled.push(node.textContent!.trim().slice(0, 40)); continue; }
              if (rect.left < left - 1 || rect.right > right + 1 || rect.top < top - 1 || rect.bottom > bottom + 1) clipped.push(node.textContent!);
              const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
              if (!hit || !element.contains(hit)) covered.push(node.textContent!);
            }
          }
          const wide = [...element.querySelectorAll("pre, code")].filter(child => child.scrollWidth > child.clientWidth + 1).length;
          const pane = element.closest<HTMLElement>("section[data-stage]");
          const convElement = pane?.querySelector(".pane-conv"), conv = convElement?.getBoundingClientRect();
          const paneBox = pane?.getBoundingClientRect();
          const whole = (target: Element | null | undefined, part: "all" | "first" | "last" = "all") => {
            if (!target) return false;
            const range = document.createRange(); range.selectNodeContents(target);
            const rects = [...range.getClientRects()].filter(rect => rect.width > 0), frame = body?.contains(target) ? body.getBoundingClientRect() : null;
            return rects.length > 0 && (part === "last" ? rects.slice(-1) : part === "first" ? rects.slice(0, 1) : rects).every(rect => rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5
              && (!frame || (rect.top >= frame.top - 0.5 && rect.bottom <= frame.bottom + 0.5)));
          };
          /* The output opens on its last line; scrolled to its start, its first line is whole. */
          const lastLine = whole([...element.querySelectorAll("pre")].at(-1), "last");
          /* As it opens, a failure shows its command and, when it wrote to
             stderr, the first line of why above the tail. */
          const commandInView = whole(element.querySelector("[data-stage-setup-command]"));
          const reasonInView = kind === "failed" || kind === "stopped" ? whole(element.querySelector("pre"), "first") : null;
          let startReached: boolean | null = null;
          if (body && body.scrollHeight > body.clientHeight + 1) {
            const at = body.scrollTop;
            body.scrollTop = -body.scrollHeight;
            if (body.scrollTop === at) body.scrollTop = 0;
            const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, { acceptNode: node => node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP });
            startReached = whole(texts.nextNode()?.parentElement, "first");
            body.scrollTop = at;
          }
          /* Every control the output draws (its copy button, its reveal) lies whole
             inside the part of the setup that holds it: a scroller holds one wholly
             in view or wholly out of it, and none hangs past its edge. */
          const controls = [...element.querySelectorAll("details button")].flatMap(control => {
            const holder = control.closest("[data-stage-setup-body], [data-stage-setup-lead]");
            if (!holder) return [];
            const frame = holder.getBoundingClientRect(), box = control.getBoundingClientRect();
            if (box.bottom <= frame.top + 0.5 || box.top >= frame.bottom - 0.5) return [];
            return box.left < frame.left - 0.5 || box.right > frame.right + 0.5 || box.top < frame.top - 0.5 || box.bottom > frame.bottom + 0.5
              || box.top < -0.5 || box.bottom > innerHeight + 0.5
              ? [{ label: control.getAttribute("aria-label") ?? control.textContent, box: [box.left, box.top, box.right, box.bottom].map(Math.round), body: [frame.left, frame.top, frame.right, frame.bottom].map(Math.round) }] : [];
          });
          const dot = element.querySelector("[data-stage-setup-dot] > span")!.firstElementChild!.getBoundingClientRect();
          return { clipped, covered, scrolled: scrolled.length, wide, controls, documentOverflow: document.documentElement.scrollWidth > innerWidth,
            scroller: body ? { height: body.clientHeight, content: body.scrollHeight } : null, lastLine, startReached,
            dotEdge: Math.round((dot.left - element.getBoundingClientRect().left) * 10) / 10,
            commandInView, reasonInView,
            pane: pane && paneBox && conv ? { overflow: pane.scrollHeight - pane.clientHeight, bottom: Math.round(paneBox.bottom),
              conversation: { top: Math.round(conv.top), bottom: Math.round(conv.bottom), line: convElement!.classList.contains("line") } } : null };
        }, view.kind);
        /* A conversation keeps room to read; an attempt with none says so in one line under the setup. */
        const paneFails = geometry.pane && (geometry.pane.overflow > 1 || geometry.pane.conversation.bottom > Math.min(geometry.pane.bottom, height)
          || geometry.pane.conversation.bottom - geometry.pane.conversation.top < (geometry.pane.conversation.line ? 1 : 48));
        if (geometry.clipped.length || geometry.covered.length || geometry.controls.length || geometry.wide || geometry.documentOverflow || paneFails
          || geometry.startReached === false || Math.abs(geometry.dotEdge) > 1
          || (opens && (!geometry.commandInView || geometry.reasonInView === false))
          || (["failed", "stopped", "long", "passed"].includes(view.kind) && !geometry.lastLine)) throw new Error(`${where}: ${JSON.stringify(geometry)}`);
        if (!opens) frames.push(await shot("-open"));
        /* On the phone the dot is its own 44 px target, every tap inside it (short
           of its control-radius corners) reaches the dot, and it takes no tap from
           the summary's target, which still closes and reopens the details. */
        let dotTarget: unknown = null;
        if (phone) {
          dotTarget = await result.evaluate(element => {
            const dot = element.querySelector("[data-stage-setup-dot]")!, summary = element.querySelector("summary")!;
            const box = dot.getBoundingClientRect(), words = summary.getBoundingClientRect();
            const x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2;
            const misses = [[-21, 0], [21, 0], [0, -21], [0, 21], [-18, -18], [18, -18], [-18, 18], [18, 18]].filter(([dx, dy]) => {
              const hit = document.elementFromPoint(x + dx, y + dy);
              return !hit || !dot.contains(hit);
            });
            const summaryHit = document.elementFromPoint(words.left + 1, (words.top + words.bottom) / 2);
            return { width: box.width, height: box.height, misses, overlap: box.right > words.left + 0.5,
              summaryEdgeHitsSummary: Boolean(summaryHit && summary.contains(summaryHit)) };
          });
          const reading = dotTarget as { width: number; height: number; misses: number[][]; overlap: boolean; summaryEdgeHitsSummary: boolean };
          if (reading.width < 44 || reading.height < 44 || reading.misses.length || reading.overlap || !reading.summaryEdgeHitsSummary)
            throw new Error(`${where}: dot target ${JSON.stringify(dotTarget)}`);
          for (const expectOpen of [false, true]) {
            await summary.tap();
            await result.locator(expectOpen ? "details[open]" : "details:not([open])").waitFor();
          }
        }
        /* The dot's popover: when it started and how long it took, inside the window, over no other words. */
        let popover: unknown = null;
        if (view.kind === "running" || view.kind === "failed") {
          const dot = result.locator("[data-stage-setup-dot]");
          await dot.scrollIntoViewIfNeeded();
          if (phone) await dot.tap(); else await dot.hover();
          const pop = page.locator("[data-stage-setup-pop]");
          await pop.waitFor();
          const text = (await pop.innerText()).trim();
          const duration = view.kind === "running" ? (lang === "uk" ? "42 с" : "42s") : (lang === "uk" ? "38 с" : "38s");
          if (!text.includes(duration)) throw new Error(`${where}: popover "${text}"`);
          popover = await pop.evaluate(element => {
            const bubble = element.closest(".card-state-pop") ?? element;
            const box = bubble.getBoundingClientRect();
            const covers: string[] = [];
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
              const node = walker.currentNode;
              if (!node.textContent?.trim() || bubble.contains(node)) continue;
              /* Only the drawn part of a line counts: a scroller hides what it holds out of view. */
              let clipLeft = -Infinity, clipTop = -Infinity, clipRight = Infinity, clipBottom = Infinity;
              for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent), frame = parent.getBoundingClientRect();
                if (/hidden|auto|scroll|clip/.test(style.overflowX)) { clipLeft = Math.max(clipLeft, frame.left); clipRight = Math.min(clipRight, frame.right); }
                if (/hidden|auto|scroll|clip/.test(style.overflowY)) { clipTop = Math.max(clipTop, frame.top); clipBottom = Math.min(clipBottom, frame.bottom); }
              }
              const range = document.createRange(); range.selectNodeContents(node);
              for (const rect of range.getClientRects()) {
                const left = Math.max(rect.left, clipLeft), right = Math.min(rect.right, clipRight), top = Math.max(rect.top, clipTop), bottom = Math.min(rect.bottom, clipBottom);
                if (right > left && bottom > top && right > box.left + 1 && left < box.right - 1 && bottom > box.top + 1 && top < box.bottom - 1) { covers.push(node.textContent!.trim().slice(0, 60)); break; }
              }
            }
            return { text: element.textContent, box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
              inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, covers };
          });
          const reading = popover as { inside: boolean; covers: string[] };
          if (!reading.inside || reading.covers.length) throw new Error(`${where}: popover ${JSON.stringify(popover)}`);
          frames.push(await shot("-popover"));
          await page.keyboard.press("Escape");
          if (phone) await page.mouse.click(2, 2);
        }
        readings.push({ host, lang, theme, width, height, state, attempt: view.attempt, words, open: opens, summaryHeight, dotTarget, frames, geometry, popover, pageErrors });
        if (pageErrors.length) throw new Error(`${where}: ${JSON.stringify(pageErrors)}`);
      }
    } finally { await context.close(); }
  }
  const sources = ["src/components/kanban/kanbanBoard.browser.test.tsx", "src/components/mobile/issue1671Evidence.browser.test.tsx", "src/components/conversation/conversationWindowEvidence.fixture.tsx", "src/components/kanban/issue1695BrowserHarness.ts",
    "src/components/pipelines/StageSetupResult.tsx", "src/components/feed/cards/OutputPreview.tsx", "src/components/kanban/StagesSheet.tsx",
    "src/components/mobile/MobilePipelineScreen.tsx", "src/lib/i18n/en.ts", "src/lib/i18n/uk.ts"];
  return { capturedAt: new Date().toISOString(), sourceDigests: Object.fromEntries(sources.map(file =>
    [file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")])), readings };
}

/** What a lane changed (docs/design/lane-diff-comments.md), shared by the board
 * and phone drivers. The fixture's lane `p-stop-once` reads a real repository
 * through the real route handler. Desktop: every state at 1440, 1024 and
 * 640 px. Phone: the first page and one open file at 390 px. Each frame is
 * checked for its state's text in view and not covered, and the board behind
 * the sheet inert. */
export async function captureLaneReviewFrames(browser: Browser, out: string, phone: boolean) {
  const os = await import("node:os");
  const { NextRequest } = await import("next/server");
  const { translate } = await import("@/lib/i18n");
  const { createLaneRepo, LANE_BRANCH } = await import("@/lib/laneReview/gitFixture");
  const { laneChangesGET } = await import("@/lib/laneReview/http");
  const { realExec } = await import("@/lib/workflows/provision");
  type PipelineRecord = import("@/lib/pipelines/types").Pipeline;

  const ID = "p-stop-once";
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lane-review-driver-"));
  const lane = createLaneRepo(repoRoot);
  /* A second file with two hunks far apart, so the diff column scrolls. */
  lane.git("checkout", "-q", "main");
  lane.write("src/long.ts", Array.from({ length: 120 }, (_, i) => `export const value${i + 1} = ${i + 1};`).join("\n") + "\n");
  const mainTip = lane.commit("long file");
  lane.git("update-ref", "refs/remotes/origin/main", mainTip);
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.git("merge", "-q", "--no-edit", "main");
  lane.git("restore", "--source=main", "assets/logo.bin");
  lane.write("src/long.ts", fs.readFileSync(path.join(lane.dir, "src/long.ts"), "utf8").replace("value10 = 10;", "value10 = 100;").replace("value110 = 110;", "value110 = 1100;"));
  const tip = lane.commit("long file edits");
  lane.git("checkout", "-q", "--detach");
  const pipeline = lane.pipeline({ id: ID }) as PipelineRecord;
  let hold: Promise<void> | null = null;
  const deps = { pipeline: (id: string) => (id === ID ? pipeline : null), exec: realExec };
  const server = await serveEvidenceFixture(out, undefined, {
    [`/api/pipelines/${ID}/changes`]: async (request: Request) => {
      if (hold) await hold;
      return laneChangesGET(new NextRequest(request), ID, deps);
    },
  });
  const readings: unknown[] = [];
  const failures: string[] = [];
  const widths = phone ? [390] : [1440, 1024, 640];
  try {
    for (const width of widths) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, tip);
      const height = phone ? 844 : 900;
      const label = `${phone ? "phone" : "desktop"}-${width}-${lang}-${theme}`;
      const fail = (text: string) => failures.push(`${label}: ${text}`);
      const tr = (key: string, params?: Record<string, string | number>) => translate(lang, key as never, params as never);
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?scenario=review-stops&laneReview=1`, { width, height }, theme, lang, "reduce", phone);
      /* One state's frame: its defining text is on the first screen and nothing covers it. */
      const frame = async (state: string, selector: string, expected: string | RegExp) => {
        const target = page.locator(selector).first();
        await target.waitFor({ timeout: 15_000 });
        const reading = await target.evaluate((element, viewport) => {
          const box = element.getBoundingClientRect();
          const x = Math.min(viewport.width - 1, Math.max(0, box.left + Math.min(box.width / 2, 40)));
          const y = Math.min(viewport.height - 1, Math.max(0, box.top + box.height / 2));
          const hit = document.elementFromPoint(x, y);
          return { text: (element.textContent ?? "").replace(/\s+/g, " ").trim(), box: [box.left, box.top, box.right, box.bottom].map(Math.round), inView: box.top >= 0 && box.left >= 0 && box.bottom <= viewport.height && box.right <= viewport.width && box.width > 0, hitInside: Boolean(hit && (element === hit || element.contains(hit) || hit.contains(element))) };
        }, { width, height });
        if (!(typeof expected === "string" ? reading.text.includes(expected) : expected.test(reading.text))) fail(`${state}: ${selector} reads ${JSON.stringify(reading.text)}, expected ${String(expected)}`);
        if (!reading.inView) fail(`${state}: ${selector} is not on the first screen (${reading.box.join(",")})`);
        if (!reading.hitInside) fail(`${state}: ${selector} is covered at its centre`);
        const geometry = phone ? null : await page.evaluate(() => {
          const board = document.querySelector(".kb-body");
          return { open: Boolean(document.querySelector("[data-lane-review]")), boardInert: Boolean(board?.closest("[inert]")) };
        });
        if (geometry && !geometry.boardInert) fail(`${state}: the board behind the sheet is not inert`);
        const file = `${label}-${state}.png`;
        await page.screenshot({ path: path.join(out, file) });
        readings.push({ label, state, file, ...reading, ...(geometry ?? {}) });
      };
      try {
        if (phone) {
          await page.locator('[data-phone-card="task:t-stop-once"]').click();
          await page.locator(`[data-phone-task-lane="${ID}"] [data-open-stages="${ID}"]`).first().click();
          await page.locator('[data-mobile2-bar] [data-mobile2-open="menu"]').click();
          await page.locator('[data-mobile2-menu-row="changes"]').click();
          await frame("list", '[data-lane-review-file="src/app.ts"]', "app.ts");
          const rows = await page.locator("[data-lane-review-file]").evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
          if (rows.some((h) => h < 44)) fail(`a phone row is under 44 px: ${rows.join(", ")}`);
          await page.locator('[data-lane-review-file="src/app.ts"]').click();
          await page.locator("[data-lane-review-rows]", { hasText: "line five" }).waitFor({ timeout: 15_000 });
          await frame("file", '[data-lane-review-file-view="src/app.ts"]', "line five");
          const sideways = await page.locator("[data-lane-review-diff]").evaluate((element) => element.scrollWidth - element.clientWidth);
          if (sideways > 0) fail(`the phone's lines scroll sideways by ${sideways} px`);
        } else {
          const card = page.locator('[data-kanban-board] .card[data-id="task:t-stop-once"]');
          await card.waitFor({ state: "attached", timeout: 30_000 });
          if (!(await card.isVisible())) {
            const status = await card.evaluate((element) => element.closest("[data-status]")?.getAttribute("data-status") ?? null);
            if (status) await page.locator(`.tabs-nav [data-tab="${status}"]`).click();
          }
          await card.scrollIntoViewIfNeeded();
          let release = () => {};
          hold = new Promise<void>((resolve) => { release = resolve; });
          await page.locator('[data-menu="task:t-stop-once"]').click();
          await page.locator(`.menu [data-cm-shown] [data-cm-section="lane:${ID}"]`).click();
          await page.locator('.menu [data-cm-shown] [data-cm-item="review-changes"]').click();
          /* A read that answers at once says nothing; one that lasts says it is loading. */
          await page.locator("[data-lane-review] [role=status]", { hasText: tr("preview.loading") }).waitFor();
          await frame("loading", "[data-lane-review] [role=status]", tr("preview.loading"));
          hold = null;
          release();
          await page.locator('[data-lane-review-state="ready"]').waitFor({ timeout: 15_000 });
          await page.locator('[data-lane-review-file="src/app.ts"]').click();
          await frame("ready", "[data-lane-review-rows]", "line five");

          /* The branch moves: a person who comes back stays on the file and sees its new lines. */
          lane.git("checkout", "-q", LANE_BRANCH);
          lane.write("src/app.ts", `line 0a\nline 0b\n${fs.readFileSync(path.join(lane.dir, "src/app.ts"), "utf8")}`);
          lane.commit("moves while the review is open");
          lane.git("checkout", "-q", "--detach");
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.locator("[data-lane-review-rows]", { hasText: "line 0a" }).waitFor();
          await frame("moved", '[data-lane-review-file-view="src/app.ts"]', "line 0a");

          lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, lane.git("rev-parse", "main"));
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await frame("empty", "[data-lane-review-empty]", tr("laneReview.empty"));
          if (await page.locator("[data-lane-review-files]").count()) fail("empty: an empty file column remains");
        }
        if (pageErrors.length) fail(`page errors: ${pageErrors.join(" | ")}`);
      } catch (error) {
        fail(String(error));
        await page.screenshot({ path: path.join(out, `${label}-error.png`) }).catch(() => undefined);
      } finally {
        await context.close();
      }
    }
  } finally {
    server.stop();
    lane.cleanup();
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  return { readings, failures };
}

/** The task album's Files view and the preview it opens (docs/design/task-file-preview.md §11.5).
 *  The page's list and content requests are answered by the real route handlers over a real
 *  repository the driver builds in a temporary directory, so every frame shows real
 *  authorization, modes, sizes and bytes. Called by the board and phone cases. */
export async function captureTaskFilesFrames(browser: Browser, out: string, phone: boolean) {
  const os = await import("node:os");
  const { NextRequest } = await import("next/server");
  const sharp = (await import("sharp")).default;
  const { translate } = await import("@/lib/i18n");
  const { LANE_BRANCH } = await import("@/lib/laneReview/gitFixture");
  const { createTaskFixture } = await import("@/lib/taskFiles/fixture");
  const { createTaskFilesCaches } = await import("@/lib/taskFiles/cache");
  const { taskFilesGET, taskFileContentGET } = await import("@/lib/taskFiles/http");
  const { realExec } = await import("@/lib/workflows/provision");

  const TASK = "t-search";
  const LANE = "p-search";
  const fixture = createTaskFixture();
  const repoRoot = fixture.dir;
  /* A valid one-page PDF, so the PDF pane has a document to draw. */
  const pdf = (() => {
    const stream = "BT /F1 24 Tf 40 120 Td (Handoff report) Tj ET";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let body = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((object, index) => { offsets.push(body.length); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
    const xref = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
    return Buffer.from(`${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  })();
  const overview = [
    "# Search rebuild: handoff", "", "The index rebuild keeps **search results** in step with the board. See [the summary](handoff/summary.md) and [the data](../data/table.csv).", "",
    "## Checklist", "", "- one **new** index", "- one old index kept for rollback", "  - nested note", "1. ordered step", "2. second step", "",
    "## Timings", "", `| ${["Step", "Cold", "Warm", "Notes", "Owner", "State", "Run"].join(" | ")} |`, `|${" --- |".repeat(7)}`,
    `| ${["list", "52 ms", "1 ms", "lane of 36 files", "builder", "done", "3"].join(" | ")} |`, "",
    "```ts", "export const answer = 42;", "```", "", "> Raw markup stays text: <script>window.ran = 1</script>", "", "[not a link](javascript:window.ran=2)", "",
  ].join("\n");
  fixture.git("checkout", "-q", LANE_BRANCH);
  fixture.write("docs/overview.md", overview);
  fixture.write("docs/report.pdf", pdf);
  fixture.write("img/shot.png", await sharp({ create: { width: 640, height: 400, channels: 3, background: "#3b5b92" } }).png().toBuffer());
  fixture.write("data/huge.txt", Buffer.alloc(9 * 1024 * 1024, 0x61));
  const tip = fixture.commit("driver documents");
  for (let index = 0; index < 230; index += 1) fixture.write(`bulk/file-${String(index).padStart(3, "0")}.txt`, `${index}\n`);
  const bulkTip = fixture.commit("many files");
  fixture.git("checkout", "-q", "--detach");
  const emptyTip = fixture.git("rev-parse", "refs/remotes/origin/main");
  const setHead = (sha: string) => fixture.git("update-ref", `refs/heads/${LANE_BRANCH}`, sha);

  type Phase = "ok" | "forced" | "missing" | "empty" | "truncated" | "failed" | "slow";
  let phase: Phase = "ok";
  let release: () => void = () => {};
  let hold: Promise<void> | null = null;
  const lane = () => ({ ...fixture.lane(), id: LANE, taskIds: [TASK], stages: [{ id: "implement", name: "implement", outputs: ["docs/handoff"] }] }) as unknown as import("@/lib/pipelines/types").Pipeline;
  let caches = createTaskFilesCaches();
  const deps = () => ({
    task: (id: string) => (id === TASK ? { id } : null),
    pipeline: (id: string) => (id === LANE ? (phase === "missing" ? { ...lane(), repoDir: `${repoRoot}-absent` } : lane()) : null),
    scope: () => null,
    exec: realExec,
    caches,
  });
  const server = await serveEvidenceFixture(out, undefined, {
    [`/api/tasks/${TASK}/files`]: async (request: Request) => {
      if (phase === "failed") return Response.json({ error: "boom" }, { status: 500 });
      if (phase === "slow") { hold ??= new Promise<void>((resolve) => { release = resolve; }); await hold; }
      const response = await taskFilesGET(new NextRequest(request), TASK, deps());
      if (phase !== "forced") return response;
      /* A direct open of a link and of an oversized file: the list marks them openable, the route still decides. */
      const body = await response.json() as { lanes: Array<{ files?: Array<{ path: string; previewable: boolean }> }> };
      for (const entry of body.lanes) for (const file of entry.files ?? []) if (["link.md", "data/huge.txt"].includes(file.path)) file.previewable = true;
      return Response.json(body);
    },
    [`/api/tasks/${TASK}/files/content`]: (request: Request) => taskFileContentGET(new NextRequest(request), TASK, deps()),
    /* The PDF pane's worker, which the page's bundle resolves beside its own script. */
    "/pdfjs-dist/build/pdf.worker.min.mjs": () => new Response(Bun.file(path.resolve("node_modules/pdfjs-dist/build/pdf.worker.min.mjs")), { headers: { "content-type": "text/javascript" } }),
  });
  const readings: unknown[] = [];
  const failures: string[] = [];
  const widths = phone ? [390] : [1440, 820];
  const prepare = (next: Phase) => {
    phase = next;
    hold = null;
    caches = createTaskFilesCaches();
    setHead(next === "empty" ? emptyTip : next === "truncated" ? bulkTip : tip);
  };
  try {
    for (const width of widths) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      const height = phone ? 844 : 900;
      const label = `${phone ? "phone" : "desktop"}-${width}-${lang}-${theme}`;
      const fail = (text: string) => failures.push(`${label}: ${text}`);
      const tr = (key: string, params?: Record<string, string | number>) => translate(lang, key as never, params as never);
      prepare("ok");
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?album=1`, { width, height }, theme, lang, "reduce", phone);
      const shot = (name: string) => page.screenshot({ path: path.join(out, `${label}-${name}.png`) });
      /* One state's frame: its defining text is on the first screen and nothing covers it. */
      const frame = async (state: string, selector: string, expected: string | RegExp) => {
        const target = page.locator(selector).first();
        await target.waitFor({ timeout: 20_000 });
        await target.scrollIntoViewIfNeeded();
        const reading = await target.evaluate((element, viewport) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(Math.min(viewport.width - 1, Math.max(0, box.left + Math.min(box.width / 2, 40))), Math.min(viewport.height - 1, Math.max(0, box.top + box.height / 2)));
          return { text: (element.textContent ?? "").replace(/\s+/g, " ").trim(), inView: box.top >= 0 && box.left >= 0 && box.bottom <= viewport.height && box.right <= viewport.width && box.width > 0, hitInside: Boolean(hit && (element === hit || element.contains(hit) || hit.contains(element))) };
        }, { width, height });
        /* Ukrainian copy holds no-break spaces; the reading folds every space. */
        const wanted = typeof expected === "string" ? expected.replace(/\s+/g, " ") : expected;
        if (!(typeof wanted === "string" ? reading.text.includes(wanted) : wanted.test(reading.text))) fail(`${state}: ${selector} reads ${JSON.stringify(reading.text)}, expected ${String(expected)}`);
        if (!reading.inView) fail(`${state}: ${selector} is not on the first screen`);
        if (!reading.hitInside) fail(`${state}: ${selector} is covered at its centre`);
        await shot(state);
        readings.push({ label, state, ...reading });
      };
      /* Geometry of the open Files view: nothing cut, nothing sideways, targets as large as the platform asks. */
      const geometry = async (state: string) => {
        const reading = await page.evaluate((isPhone) => {
          const body = document.querySelector<HTMLElement>("[data-album-files-body]")!;
          const box = body.getBoundingClientRect();
          const rows = [...body.querySelectorAll<HTMLElement>("[data-task-file]")];
          const cut: string[] = [];
          for (const row of rows) {
            row.scrollIntoView({ block: "nearest" });
            const rect = row.getBoundingClientRect();
            if (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5 || rect.left < box.left - 0.5 || rect.right > box.right + 0.5) cut.push(row.dataset.taskFile!);
            for (const fixed of row.querySelectorAll<HTMLElement>("span.shrink-0")) if (fixed.scrollWidth > fixed.clientWidth + 1) cut.push(`${row.dataset.taskFile}: ${fixed.textContent}`);
          }
          body.scrollTop = 0;
          const small = [...document.querySelectorAll<HTMLElement>("[data-task-album] button")].filter((button) => button.getBoundingClientRect().width > 0 && Math.min(button.getBoundingClientRect().height, button.getBoundingClientRect().width) < (isPhone ? 44 : 28)).map((button) => button.dataset.taskFile ?? button.textContent?.trim() ?? "?");
          const dialog = document.querySelector<HTMLElement>("[data-task-album] [role=dialog]")!.getBoundingClientRect();
          return { sideways: body.scrollWidth - body.clientWidth, cut, small, rows: rows.length, dialog: [dialog.left, dialog.top, dialog.right, dialog.bottom].map(Math.round), viewport: [innerWidth, innerHeight] };
        }, phone);
        readings.push({ label, state: `${state}-geometry`, ...reading });
        if (reading.sideways > 0) fail(`${state}: the list scrolls sideways by ${reading.sideways}`);
        if (reading.cut.length) fail(`${state}: cut or clipped: ${reading.cut.join("; ")}`);
        if (reading.small.length) fail(`${state}: targets under the floor: ${reading.small.join("; ")}`);
        if (reading.dialog[2]! > reading.viewport[0]! || reading.dialog[3]! > reading.viewport[1]!) fail(`${state}: the dialog leaves the window`);
      };
      const closeAlbum = async () => { await page.locator("[data-album-close]").click(); await page.locator("[data-task-album]").waitFor({ state: "detached" }); };
      const openFiles = async () => {
        if (phone) await page.locator(`[data-phone-task-files="${TASK}"]`).click();
        else { await page.locator(`${"[data-kanban-board]"} .card[data-id="task:${TASK}"] [data-album-button="${TASK}"]`).click(); await page.waitForSelector("[data-album-view]"); await page.locator("[data-album-view='files']").click(); }
      };
      const enter = async (next: Phase) => {
        if (await page.locator("[data-task-album]").count()) await closeAlbum();
        prepare(next);
        await openFiles();
      };
      try {
        /* The entry. */
        if (phone) {
          await page.waitForSelector("[data-phone-kanban]", { timeout: 30_000 });
          const tab = page.locator('[data-phone-kanban-tab="assigned"]');
          if (await tab.count()) await tab.first().click();
          await page.waitForTimeout(500);
          const phoneCard = page.locator(`[data-phone-card="task:${TASK}"]`).first();
          await phoneCard.scrollIntoViewIfNeeded();
          await phoneCard.click();
          const row = page.locator(`[data-phone-task-files="${TASK}"]`);
          await row.waitFor({ timeout: 10_000 });
          await row.scrollIntoViewIfNeeded();
          await shot("entry");
          const entry = await row.evaluate((element) => ({ text: element.textContent, height: Math.round(element.getBoundingClientRect().height) }));
          readings.push({ label, state: "entry", ...entry });
          if (!entry.text?.includes(tr("files.title")) || entry.height < 44) fail(`the task screen's Files row reads ${JSON.stringify(entry)}`);
        } else {
          const button = page.locator(`[data-kanban-board] .card[data-id="task:${TASK}"] [data-album-button="${TASK}"]`);
          await button.waitFor({ timeout: 30_000 });
          /* The picture count arrives with the board's summary read. */
          await page.waitForFunction((id) => /\d/.test(document.querySelector(`[data-album-button="${id}"]`)?.textContent ?? ""), TASK, { timeout: 30_000 });
          const withPictures = await button.evaluate((element) => ({ aria: element.getAttribute("aria-label"), text: element.textContent }));
          /* A task with lanes and no pictures: the Files entry alone. */
          const bare = page.locator(`[data-kanban-board] .card[data-id="task:t-upload"] [data-album-button="t-upload"]`);
          await bare.waitFor({ timeout: 10_000 });
          await page.locator(`[data-kanban-board] .card[data-id="task:t-upload"]`).evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(300);
          await page.locator(`[data-kanban-board] .card[data-id="task:t-upload"]`).screenshot({ path: path.join(out, `${label}-entry-files-only.png`) });
          const bareReading = await bare.evaluate((element) => ({ aria: element.getAttribute("aria-label"), digits: /\d/.test(element.textContent ?? "") }));
          readings.push({ label, state: "entry", withPictures, bareReading });
          if (bareReading.digits || !bareReading.aria?.startsWith(tr("album.buttonAriaFilesOnly", { title: "" }).split("«")[0]!)) fail(`the picture-less card's entry reads ${JSON.stringify(bareReading)}`);
          if (!withPictures.aria || !/\d/.test(withPictures.text ?? "")) fail(`the card with pictures says ${JSON.stringify(withPictures)}`);
        }

        /* The list, every state. */
        await enter("slow");
        await frame("loading", "[data-task-files] [role=status]", tr("common.loadingCap"));
        release();
        await page.waitForSelector("[data-task-file]", { timeout: 20_000 });
        await frame("list", "[data-task-file='docs/handoff/summary.md']", "summary.md");
        await geometry("list");
        const listText = await page.locator("[data-task-files]").innerText();
        for (const word of [tr("files.at", { sha: "" }).trim().split(" ")[0]!, tr("files.running")]) if (!listText.includes(word)) fail(`list: missing «${word}»`);
        const declared = await page.locator("[data-task-file-declared]").first().innerText();
        if (!declared.includes(tr("files.declared", { stage: "" }).replace(/[: ]+$/, "").replace(/\{.*$/, "").trim().split(" ").pop() ?? "")) fail(`list: the declared mark reads ${declared}`);
        if ((await page.locator("[data-task-file='link.md'] button, [data-task-file='vendor/module.md'] button, [data-task-file='data/huge.txt'] button").count()) !== 0) fail("list: a row that cannot open is a button");
        const order = await page.locator("[data-task-file]").evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.taskFile));
        if (order[0] !== "docs/handoff/notes.md" || order[1] !== "docs/handoff/summary.md") fail(`list: the order starts ${JSON.stringify(order.slice(0, 3))}`);
        await page.locator("[data-task-files-fold]").click();
        await frame("folded-open", "[data-task-files-fold]", tr("files.less"));
        await geometry("folded-open");
        await page.locator("[data-task-file='src/gone.ts']").scrollIntoViewIfNeeded();
        await shot("folded-rows");
        await enter("truncated");
        await frame("truncated", "[data-task-files-truncated]", lang === "en" ? /more files? not listed/ : /не показано/);
        await geometry("truncated");
        await enter("empty");
        await frame("empty", "[data-task-files-empty]", tr("files.empty"));
        await enter("missing");
        await frame("unavailable", "[data-task-files-unavailable]", tr("files.unavailable.repository"));
        await enter("failed");
        await frame("failed", "[data-task-files-failed]", tr("files.failed"));

        /* The preview: Markdown, source, text, image, PDF, and the route's refusals. */
        await enter("forced");
        const open = async (file: string) => {
          const row = page.locator(`[data-task-file="${file}"] button`);
          await row.scrollIntoViewIfNeeded();
          await row.focus();
          await row.click();
        };
        const sheetReading = async (state: string) => {
          const reading = await page.evaluate(({ isPhone, width: w, height: h }) => {
            const sheet = document.querySelector<HTMLElement>("[data-artifact-preview]")!;
            const box = sheet.getBoundingClientRect();
            const album = document.querySelector<HTMLElement>("[data-task-album] [role=dialog]")!.getBoundingClientRect();
            const probeX = Math.min(w - 2, Math.max(box.left + 2, isPhone ? w / 2 : box.left + 20));
            const probeY = Math.max(0, Math.min(h - 2, box.top + box.height / 2));
            const hit = document.elementFromPoint(probeX, probeY);
            const controls = [...sheet.querySelectorAll<HTMLElement>("[data-preview-bar] a, [data-preview-bar] button")].map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0);
            const md = sheet.querySelector<HTMLElement>("[data-md-scroll]");
            return {
              state: sheet.dataset.artifactState, kind: sheet.dataset.artifactKind, z: Number(getComputedStyle(sheet).zIndex),
              albumZ: Number(getComputedStyle(document.querySelector<HTMLElement>("[data-task-album]")!).zIndex),
              box: [box.left, box.top, box.right, box.bottom].map(Math.round), album: [album.left, album.right].map(Math.round),
              hitInside: Boolean(hit && sheet.contains(hit)), inViewport: box.left >= 0 && box.top >= 0 && box.right <= w + 0.5 && box.bottom <= h + 0.5,
              controlMin: controls.length ? Math.round(Math.min(...controls.map((rect) => Math.min(rect.width, rect.height)))) : null,
              sideways: md ? md.scrollWidth - md.clientWidth : 0,
              text: (sheet.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
              scripts: sheet.querySelectorAll("script, iframe, object, embed").length, ran: (window as unknown as { ran?: number }).ran ?? null,
            };
          }, { isPhone: phone, width, height });
          readings.push({ label, step: `${state}-sheet`, ...reading });
          if (reading.z <= reading.albumZ) fail(`${state}: the sheet (z ${reading.z}) is not above the album (z ${reading.albumZ})`);
          if (!reading.hitInside) fail(`${state}: the album shows through the sheet at its centre`);
          if (!reading.inViewport) fail(`${state}: the sheet leaves the window ${reading.box.join(",")}`);
          if (phone && (reading.box[0] !== 0 || reading.box[2] !== width)) fail(`${state}: the sheet does not take the phone screen`);
          if (phone && reading.controlMin !== null && reading.controlMin < 44) fail(`${state}: a sheet control is ${reading.controlMin}px`);
          if (reading.scripts || reading.ran !== null) fail(`${state}: active content ran or rendered (${reading.scripts} nodes, ran ${reading.ran})`);
          return reading;
        };
        await open("docs/overview.md");
        await page.waitForSelector("[data-md-scroll]", { timeout: 20_000 });
        await page.waitForTimeout(300);
        const md = await sheetReading("markdown");
        if (md.state !== "ready" || !md.text.includes("Search rebuild")) fail(`markdown: ${JSON.stringify(md)}`);
        if (md.sideways > 0) fail(`markdown: the document scrolls sideways by ${md.sideways}`);
        await shot("markdown");
        /* The wide table scrolls inside its own frame; the page does not. */
        const tableFits = await page.evaluate(() => { const md = document.querySelector<HTMLElement>("[data-md-scroll]")!; return md.scrollWidth <= md.clientWidth + 1; });
        if (!tableFits) fail("markdown: the table widens the document");
        await page.locator("[data-preview-mode='source']").click();
        await page.waitForSelector("[data-line-number]", { timeout: 20_000 });
        await shot("markdown-source");
        /* Modal: Tab from the sheet never reaches the album rows behind it. */
        for (let press = 0; press < 14; press += 1) await page.keyboard.press("Tab");
        const trapped = await page.evaluate(() => Boolean(document.activeElement?.closest("[data-artifact-preview]")));
        if (!trapped) fail("markdown: Tab left the sheet for the album behind it");
        await page.keyboard.press("Escape");
        await page.locator("[data-artifact-preview]").waitFor({ state: "detached" });
        const focused = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest("[data-task-file]")?.getAttribute("data-task-file") ?? null);
        if (focused !== "docs/overview.md") fail(`focus after Escape is on ${focused}`);
        if (!await page.locator("[data-task-album]").count()) fail("Escape closed the album with the sheet");
        for (const [state, file, wait] of [["text", "data/table.csv", "[data-line-number]"], ["image", "img/shot.png", "[data-preview-image], img[src^='blob:']"], ["pdf", "docs/report.pdf", "canvas"]] as const) {
          await open(file);
          await page.waitForSelector(wait, { timeout: 30_000 });
          await page.waitForTimeout(500);
          const reading = await sheetReading(state);
          if (reading.state !== "ready") fail(`${state}: the sheet reads ${reading.state}`);
          await shot(state);
          await page.keyboard.press("Escape");
          await page.locator("[data-artifact-preview]").waitFor({ state: "detached" });
        }
        /* A binary file with a text extension lists as a row that cannot open, so it never reaches a sheet whose header and body disagree. */
        if ((await page.locator("[data-task-file='docs/binary.md'] button").count()) !== 0) fail("list: the binary file with a text extension is a button");
        for (const [state, file, expected] of [["link", "link.md", "link"], ["oversized", "data/huge.txt", "oversized"]] as const) {
          await open(file);
          await page.waitForSelector(`[data-artifact-state="${expected}"]`, { timeout: 20_000 });
          const reading = await sheetReading(state);
          if (reading.state !== expected) fail(`${state}: the sheet reads ${reading.state}`);
          await shot(state);
          await page.keyboard.press("Escape");
          await page.locator("[data-artifact-preview]").waitFor({ state: "detached" });
        }
        if (pageErrors.length) fail(`page errors: ${pageErrors.join(" | ")}`);
      } catch (error) {
        fail(String(error).split("\n").slice(0, 4).join(" "));
        await page.screenshot({ path: path.join(out, `${label}-error.png`) }).catch(() => undefined);
      } finally {
        release();
        await context.close();
      }
    }
  } finally {
    server.stop();
    fixture.cleanup();
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  void os;
  return { readings, failures };
}

/** Shared creation journey, called by the board and phone evidence drivers. */
export async function captureTaskDueFrames(browser: Browser, base: string, out: string, phone: boolean) {
  const { defaultTaskDue, formatDue } = await import("@/lib/tasks/helpers");
  const { translate } = await import("@/lib/i18n");
  const readings: unknown[] = [];
  const now = new Date("2026-10-23T10:12:34.567Z");
  const widths = phone ? [390] : [1440, 1220, 1000, 700];
  for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of widths) {
    const viewport = { width, height: phone ? 844 : width === 700 ? 700 : width === 1000 ? 700 : width === 1220 ? 800 : 900 };
    const context = await browser.newContext({ viewport, colorScheme: theme, reducedMotion: "reduce", timezoneId: "Europe/Kyiv", ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(({ lang, theme }) => { localStorage.setItem("llv_lang", lang); localStorage.setItem("llv-theme", theme); }, { lang, theme });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.setFixedTime(now);
    const open = async () => {
      if (phone) {
        await page.locator('[data-mobile2-open="menu"]').first().click();
        await page.locator('[data-mobile2-menu-row="new-task"]').click();
      } else {
        await page.locator("[data-bar-create]").click();
        await page.locator('.menu [role="menuitem"]').first().click();
      }
      await page.locator("[data-task-due]").waitFor();
    };
    try {
      await page.goto(`${base}?scenario=stages#p=atlas`);
      await page.evaluate(() => {
        const target = window as unknown as { taskDueWrites: Record<string, unknown>[] };
        target.taskDueWrites = [];
        const original = window.fetch;
        window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          if (new URL(String(input), location.origin).pathname === "/api/tasks" && init?.method === "POST") {
            target.taskDueWrites.push(JSON.parse(String(init.body)));
          }
          return original(input, init);
        }) as typeof window.fetch;
      });
      await open();
      const chip = page.locator("[data-task-due]");
      const field = chip.locator("input");
      const expected = defaultTaskDue(now.getTime(), "Europe/Kyiv");
      const defaultWord = translate(lang, "tasks.defaultDueWord");
      const frame = async (state: string, at: string) => {
        const isDefault = state !== "picked";
        expect((await chip.innerText()).replace(/\s+/g, " ").trim()).toBe(isDefault ? `${defaultWord} · ${formatDue(at, "Europe/Kyiv", lang)}` : formatDue(at, "Europe/Kyiv", lang));
        const geometry = await chip.evaluate(el => {
          const box = el.getBoundingClientRect();
          const range = document.createRange(); range.selectNodeContents(el.querySelector("label")!);
          const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
          const visible = lines.every(r => r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight);
          const label = el.querySelector("label")!;
          const textRects: DOMRect[] = [];
          const textWalker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
          for (let t = textWalker.nextNode(); t; t = textWalker.nextNode()) {
            if (!t.textContent?.trim()) continue;
            const text = document.createRange(); text.selectNodeContents(t);
            textRects.push(...text.getClientRects());
          }
          const unobscured = textRects.length > 0 && textRects.every(r => {
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!hit && el.contains(hit);
          });
          /* The label and the row's other text each stay on one line. */
          const oneLine = (node: Element) => {
            const tops = new Set<number>();
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            for (let t = walker.nextNode(); t; t = walker.nextNode()) {
              if (!t.textContent?.trim()) continue;
              const r = document.createRange(); r.selectNodeContents(t);
              for (const q of r.getClientRects()) if (q.width > 0) tops.add(Math.round(q.top));
            }
            return tops.size <= 1;
          };
          const row = el.closest("[data-mobile2-tools-settings], [data-testid='composer-options-row']") ?? el.parentElement!;
          const rowLines = [...row.querySelectorAll("span")].filter(n => !n.querySelector("span") && n.textContent?.trim()).map(oneLine);
          const reset = el.querySelector("button");
          const resetBox = reset?.getBoundingClientRect();
          const style = getComputedStyle(label);
          return {
            x: box.x, y: box.y, width: box.width, height: box.height, visible, unobscured, focus: document.activeElement?.tagName,
            oneLine: oneLine(label) && rowLines.every(Boolean), reset: resetBox ? { width: resetBox.width, height: resetBox.height, title: reset!.title } : null,
            border: style.borderTopWidth, borderColor: style.borderTopColor, fill: style.backgroundColor,
          };
        });
        expect(geometry.visible).toBe(true); expect(geometry.unobscured).toBe(true); expect(geometry.oneLine).toBe(true);
        if (state === "picked") {
          expect(geometry.reset!.width).toBeGreaterThanOrEqual(phone ? 44 : 24); expect(geometry.reset!.height).toBeGreaterThanOrEqual(phone ? 44 : 24);
          expect(geometry.reset!.title).toBe(translate(lang, "tasks.resetDue"));
        } else {
          expect(geometry.reset).toBeNull();
          expect(parseFloat(geometry.border)).toBeGreaterThan(0);
          const card = await page.evaluate(() => {
            for (let n: Element | null = document.querySelector("[data-task-due]")!.parentElement; n; n = n.parentElement) {
              const c = getComputedStyle(n).backgroundColor;
              if (c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c;
            }
            return "rgb(255, 255, 255)";
          });
          const contrast = await page.evaluate(([a, b]) => {
            const probe = document.createElement("canvas").getContext("2d")!;
            const lum = (c: string) => { probe.fillStyle = "#000"; probe.fillStyle = c; probe.fillRect(0, 0, 1, 1); const [r, g, bl] = probe.getImageData(0, 0, 1, 1).data; const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl); };
            const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05);
          }, [geometry.borderColor, card] as [string, string]);
          expect(contrast).toBeGreaterThanOrEqual(3);
          (geometry as Record<string, unknown>).edgeContrast = contrast;
        }
        const file = `${phone ? "phone" : "desktop"}-${width}-${lang}-${theme}-${state}.png`;
        await page.screenshot({ path: path.join(out, file) });
        readings.push({ lang, theme, phone, width, state, file, geometry, shownAt: at });
      };
      expect(await chip.getAttribute("data-task-due")).toBe("default");
      expect(await field.inputValue()).toBe("2026-10-26T13:00");
      await frame("default", expected.dueAt);
      await field.fill("2026-10-30T15:00");
      expect(await chip.getAttribute("data-task-due")).toBe("picked");
      await frame("picked", "2026-10-30T13:00:00.000Z");
      const picked = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("llvTaskDraft:")).map(key => JSON.parse(localStorage.getItem(key)!)));
      expect(picked).toHaveLength(1);
      expect(picked[0]).toMatchObject({ dueAt: "2026-10-30T13:00:00.000Z", dueTz: await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone) });
      await chip.getByRole("button", { name: translate(lang, "tasks.resetDue") }).click();
      expect(await chip.getAttribute("data-task-due")).toBe("default");
      await frame("reset", expected.dueAt);
      // A long-lived draft refreshes its preview without persisting a default.
      await page.clock.setFixedTime(new Date("2026-10-30T10:12:34.567Z"));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-task-due] input')?.value === "2026-11-02T13:00");
      expect(await chip.getAttribute("data-task-due")).toBe("default");
      if (width !== widths[0]) continue;
      const form = chip.locator("xpath=ancestor::form[1]");
      await form.locator("textarea").fill("A dated outcome");
      // Submit through the same form as the visible create control.
      await form.evaluate(el => (el as HTMLFormElement).requestSubmit());
      await page.waitForFunction(() => !document.querySelector("[data-task-due]"));
      const writes = await page.evaluate(() => (window as unknown as { taskDueWrites: Record<string, unknown>[] }).taskDueWrites);
      expect(writes).toHaveLength(1);
      expect(writes[0].dueAt).toBeUndefined(); expect(writes[0].dueTz).toBeUndefined();
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }
  const sourceDigests = Object.fromEntries([
    "src/components/tasks/TaskComposer.tsx", "src/components/tasks/TaskSheet.tsx", "src/hooks/useTaskDraft.ts", "src/lib/tasks/helpers.ts",
    "src/lib/i18n/en.ts", "src/lib/i18n/uk.ts", "src/components/kanban/issue1695BrowserHarness.ts",
    phone ? "src/components/mobile/issue1671Evidence.browser.test.tsx" : "src/components/kanban/kanbanBoard.browser.test.tsx",
  ].map(file => [file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]));
  const record = JSON.stringify({ capturedAt: new Date().toISOString(), clock: now.toISOString(), sourceDigests, readings }, null, 2) + "\n";
  fs.writeFileSync(path.join(out, "readings.json"), record);
  fs.mkdirSync("evidence/task-due-composer", { recursive: true });
  fs.writeFileSync(`evidence/task-due-composer/${phone ? "phone" : "desktop"}.json`, record);
}

/*
 * The task's «Summary» panel and the timeline's result lines (the operator's
 * variant 3 «Панеллю», 2026-10-26), through the product's own board and phone
 * task screen over `?scenario=task-summary`, whose `/api/files` and
 * `/api/tasks` this payload answers. One finished task, «t-csv», with three
 * lanes: a build retried after a lost host, a review that failed and the fix
 * answering it, a refresh lane after the update from main, and a deploy whose
 * stage wrote the summary (with what is left); an older agent note it hides.
 * «t-long» carries the longest summary the limits admit, written by the
 * orchestrator, a newer note beside it and a running fix that answers its
 * review. «t-plain» has no summary at all. Every line is in the frame's language.
 */
const TASK_SUMMARY_NOW = Date.parse("2026-10-24T13:30:00.000Z");

export function taskSummaryResponse(lang: "en" | "uk", now = TASK_SUMMARY_NOW) {
  const L = (en: string, uk: string) => (lang === "uk" ? uk : en);
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const role = (roleId: string) => ({ roleId, engine: "claude", model: "claude-opus-5-5", effort: "high", access: roleId === "reviewer" ? "read-only" : "read-write", promptScaffold: null });
  const stage = (id: string, roleId: string, next: string | null, onFail: unknown = null) => ({ id, kind: "run", role: { roleId }, prompt: "{{task}}", next, onFail, effectiveRole: role(roleId) });
  type Over = { activatedBy?: { stageId: string; attempt: number; edge: "pass" | "fail" } | null; findings?: string[]; result?: string; error?: string };
  const attempt = (pipelineId: string, stageId: string, roleId: string, n: number, from: number, to: number | null, state: string, over: Over = {}) => {
    const status = state === "failed" || over.findings?.length ? "fail" : "pass";
    const verdict = to === null ? null : { status, findings: over.findings ?? [] };
    return {
      n, state, effectiveRole: role(roleId), launchId: `launch-${pipelineId}-${stageId}-${n}`, conversationId: `conversation_${pipelineId}_${stageId}_${n}`,
      sessionId: null, agentPath: `/sessions/atlas/${pipelineId}-${stageId}-${n}.jsonl`, paneId: null, flowId: null,
      startedAt: iso(from), completedAt: to === null ? null : iso(to), input: null, activatedBy: over.activatedBy ?? null, output: null, verdict, error: over.error ?? null,
      report: to === null || over.error ? null : { seq: n, at: iso(to), actor: { kind: "agent", conversationId: `conversation_${pipelineId}_${stageId}_${n}` }, verdict, summary: "", provenance: null, calls: 1, ...(over.result ? { result: over.result } : {}) },
    };
  };
  const lane = (id: string, taskId: string, title: string, created: number, closed: number | null, stages: unknown[], runs: unknown[], over: Record<string, unknown> = {}) => ({
    id, task: title, taskIds: [taskId], project: "atlas", repoDir: "/repo/atlas", worktreeDir: `/repo/atlas/pipelines/${id}`, branch: `pipeline/${id}`, baseBranch: "main", baseRef: "main",
    lastPassedCommit: "9f3e1c2a7b5d4e6f8a0b1c2d3e4f5a6b7c8d9e0f", stages, runs, cursor: null, state: closed === null ? "running" : "completed", pausedState: null, stateDetail: null,
    srcPath: null, srcConversationId: null, createdAt: iso(created), closedAt: closed === null ? null : iso(closed), updatedAt: iso(closed ?? 1), ...over,
  });
  const data = {
    fixResult: L("A retry resumes from the last confirmed chunk; a 503 test; a 30\u00a0s timeout per chunk", "Повтор іде з останньої підтвердженої частини; тест на 503; таймаут 30\u00a0с на частину"),
    refreshFix: L("Removed the marker; both changes kept, the rate limit and the retry; tests green", "Маркер прибрано; збережено обидві зміни, ліміт швидкості й повтор; тести зелені"),
  };
  const fail = (stageId: string, n: number) => ({ stageId, attempt: n, edge: "fail" as const });
  const pass = (stageId: string, n: number) => ({ stageId, attempt: n, edge: "pass" as const });
  const pipelines = [
    lane("p-export", "t-csv", L("CSV export: streaming writes and a retry on 503", "Експорт CSV: потоковий запис і повтор на 503"), 296, 168,
      [stage("build", "builder", "review"), stage("review", "reviewer", null, { to: "fix", maxRounds: 3 }), stage("fix", "builder", "review")],
      [
        { stageId: "build", attempts: [
          attempt("p-export", "build", "builder", 1, 295, 290, "failed", { error: "stage host was lost while its turn was open" }),
          attempt("p-export", "build", "builder", 2, 289, 256, "passed", { result: L("The writer streams straight into the upload, with no temporary file; the in-memory path is gone", "Запис іде потоком одразу у вивантаження, без тимчасового файлу; шлях через пам’ять вилучено") }),
        ] },
        { stageId: "review", attempts: [
          attempt("p-export", "review", "reviewer", 1, 254, 236, "passed", { activatedBy: pass("build", 2), findings: ["P1 — duplicate rows", "P2 — no retry test", "P2 — no timeout"], result: L("Duplicate rows after a retry, no retry test, no upload timeout", "Дублі рядків після повтору, без тесту на повтор і без таймауту") }),
          attempt("p-export", "review", "reviewer", 2, 209, 196, "passed", { activatedBy: pass("fix", 1), result: L("No findings; memory stays under 120\u00a0MB", "Без зауважень; пам’ять не перевищує 120\u00a0МБ") }),
        ] },
        { stageId: "fix", attempts: [
          attempt("p-export", "fix", "builder", 1, 234, 211, "passed", { activatedBy: fail("review", 1), result: data.fixResult }),
        ] },
      ],
      { merge: { state: "merged", by: "auto-merge", repository: "atlas/atlas", prNumber: 412, updates: [{ requestedAt: iso(160), head: null }], requestedAt: iso(166), mergedAt: iso(120), blockedAt: null, reason: null, updatedAt: iso(120) } }),
    lane("p-refresh", "t-csv", L("Refresh the PR branch", "Оновити гілку PR"), 158, 124,
      [stage("refresh", "builder", "review"), stage("review", "reviewer", null, { to: "refresh", maxRounds: 2 })],
      [
        { stageId: "refresh", attempts: [
          attempt("p-refresh", "refresh", "builder", 1, 157, 146, "passed", { result: L("Merged main: a conflict in upload.ts with #408, the rate limit", "Влито main: конфлікт в upload.ts з #408, обмеженням швидкості") }),
          attempt("p-refresh", "refresh", "builder", 2, 139, 134, "passed", { activatedBy: fail("review", 1), result: data.refreshFix }),
        ] },
        { stageId: "review", attempts: [
          attempt("p-refresh", "review", "reviewer", 1, 145, 140, "passed", { activatedBy: pass("refresh", 1), findings: ["P1 — a conflict marker is left"], result: L("A conflict marker is left in upload.ts", "В upload.ts лишився маркер конфлікту") }),
          attempt("p-refresh", "review", "reviewer", 2, 133, 124, "passed", { activatedBy: pass("refresh", 2), result: L("The conflict resolution is right; nothing else changed", "Розв’язання конфлікту правильне; більше нічого не змінено") }),
        ] },
      ],
      { refreshOf: { pipelineId: "p-export", base: "main" } }),
    lane("p-deploy", "t-csv", L("Deploy to production", "Розгортання на прод"), 112, 85,
      [stage("deploy", "deployer", null)],
      [{ stageId: "deploy", attempts: [attempt("p-deploy", "deploy", "deployer", 1, 110, 85, "passed", { result: L("A check export on production passed without errors", "Контрольний експорт на проді пройшов без помилок") })] }]),
    lane("p-long", "t-long", L("Search filters keep their state", "Фільтри пошуку зберігають стан"), 60, null,
      [stage("build", "builder", "review"), stage("review", "reviewer", null, { to: "fix", maxRounds: 2 }), stage("fix", "builder", "review")],
      [
        { stageId: "build", attempts: [attempt("p-long", "build", "builder", 1, 58, 40, "passed", { result: L("Filters live in the address and come back after a product page", "Фільтри живуть в адресі й повертаються після сторінки товару") })] },
        { stageId: "review", attempts: [attempt("p-long", "review", "reviewer", 1, 39, 30, "passed", { activatedBy: pass("build", 1), findings: ["P2 — the sort order is lost"], result: L("The sort order is still lost on the way back", "Порядок сортування досі губиться при поверненні") })] },
        { stageId: "fix", attempts: [attempt("p-long", "fix", "builder", 1, 29, null, "running", { activatedBy: fail("review", 1) })] },
      ],
      { cursor: { stageId: "fix", state: "running", input: null, activatedBy: fail("review", 1) } }),
  ];
  /* Close to the 120 and 600 characters `stage_report` and `update_task` admit, each ending on a whole word. */
  const longHeadline = L(
    "Search filters, the sort order and the page number now survive going back, a reload and a link sent to a colleague",
    "Фільтри пошуку, сортування й номер сторінки тепер переживають повернення назад, перезавантаження і посилання колезі",
  );
  const longText = L(
    "Every filter the person sets is written into the address as they choose it, so going back from a product page, reloading the tab or opening a link a colleague sent shows the same results in the same order. The page number is kept too, and a filter that no longer exists in the catalogue is dropped quietly instead of emptying the list. Old links without filters open the catalogue as before. The address stays readable: each filter is one short word, and the order of the words never changes what the list shows, so two people comparing links see the same thing. Nothing else changed.",
    "Кожен фільтр, який людина обирає, одразу записується в адресу, тож повернення зі сторінки товару, перезавантаження вкладки чи посилання від колеги показують ті самі результати в тому самому порядку. Номер сторінки теж зберігається, а фільтр, якого вже немає в каталозі, тихо відкидається, і список не порожніє. Старі посилання без фільтрів відкривають каталог, як і раніше. Адреса лишається читабельною: кожен фільтр — одне коротке слово, а порядок слів не змінює того, що показує список, тож двоє людей, які порівнюють посилання, бачать одне й те саме. Більше нічого не змінено.",
  );
  const tasks = [
    { id: "t-csv", project: "atlas", status: "done", placement: "unplaced", board: "shown", assignments: [], revision: "r-t-csv",
      text: `${L("CSV export fails on large projects", "Експорт CSV падає на великих проєктах")}\n${L("Past 50k rows the export worker runs out of memory.", "Понад 50\u00a0тис. рядків воркер експорту вилітає по пам’яті.")}`,
      createdAt: iso(300), updatedAt: iso(83), doneAt: iso(83),
      note: { text: L("Deployed 2.14.1; an 80k-row export passed on production.", "Розгорнуто 2.14.1; експорт 80\u00a0тис. рядків на проді пройшов."), author: { kind: "agent", conversationId: "conversation_p-deploy_deploy_1" }, updatedAt: iso(84) },
      summary: {
        headline: L("CSV export holds up on large projects", "Експорт CSV витримує великі проєкти"),
        text: L("The file is written as a stream in 5,000-row chunks; a storage failure gets three retries (1\u00a0→\u00a02\u00a0→\u00a04\u00a0s), then a clear error. 80k rows take 6\u00a0s; the file format is unchanged.", "Файл пишеться потоком частинами по 5\u00a0000 рядків; збій сховища дає три повтори (1\u00a0→\u00a02\u00a0→\u00a04\u00a0с), далі зрозуміла помилка. 80\u00a0тис. рядків проходять за 6\u00a0с; формат файлу той самий."),
        left: L("nothing required; an idea: show the export's progress in the\u00a0UI", "нічого обов’язкового; ідея: показувати прогрес експорту в інтерфейсі"),
        author: { kind: "stage", pipelineId: "p-deploy", stageId: "deploy", attempt: 1, conversationId: "conversation_p-deploy_deploy_1" }, updatedAt: iso(83),
      } },
    { id: "t-long", project: "atlas", status: "assigned", placement: "unplaced", board: "shown", assignments: [], revision: "r-t-long",
      text: `${L("Search filters lose their state", "Фільтри пошуку губляться")}\n${L("Going back from a product resets them.", "Після повернення з товару скидаються.")}`,
      createdAt: iso(70), updatedAt: iso(20),
      summary: { headline: longHeadline, text: longText, author: { kind: "orchestrator", conversationId: "conversation_seat" }, updatedAt: iso(45) },
      note: { text: L("The fix for the sort order is running.", "Виправлення сортування працює."), author: { kind: "orchestrator", conversationId: "conversation_seat" }, updatedAt: iso(20) } },
    { id: "t-plain", project: "atlas", status: "inbox", placement: "unplaced", board: "shown", assignments: [], revision: "r-t-plain",
      text: `${L("Orders page is slow on phones", "Сторінка замовлень повільна на телефоні")}\n${L("Over 3\u00a0s on a mid-range phone.", "Понад 3\u00a0с на середньому телефоні.")}`,
      createdAt: iso(200), updatedAt: iso(200) },
  ];
  return {
    tasks,
    body: { files: [], tasks, pipelines, flows: [], workflows: [], projectCatalog: [{ project: "atlas", displayName: "Atlas", conversations: 0, smt: now / 1000 }], projectCwds: { atlas: "/repo/atlas" }, systemHealth: {} },
    texts: { ...data, longHeadline, longText },
  };
}

/** The driver's answers for `?scenario=task-summary`, in the language the page asks with (`&lang=`). */
export function taskSummaryResponses(): Record<string, (request: Request) => Response> {
  const lang = (request: Request) => (new URL(request.headers.get("referer") ?? "http://x/").searchParams.get("lang") === "uk" ? "uk" : "en");
  return {
    "/api/files": (request) => Response.json(taskSummaryResponse(lang(request)).body),
    "/api/tasks": (request) => Response.json({ tasks: taskSummaryResponse(lang(request)).tasks }),
  };
}

/** Every text range under `selector` inside `scope`: whole in the window, never cut by a scrolling or
    clipping ancestor, never ended in an ellipsis, and no number on another line than its unit, nor a pause
    sequence («1 → 2 → 4 s») or a spaced thousand («5 000») broken inside. Returns the failures, empty when everything is whole. */
async function wholeTextFailures(page: Page, scope: string, selector: string): Promise<string[]> {
  return page.evaluate(({ scope, selector }) => {
    const failures: string[] = [];
    for (const element of document.querySelector(scope)?.querySelectorAll<HTMLElement>(selector) ?? []) {
      const clips: DOMRect[] = [];
      for (let node = element.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (/(hidden|auto|scroll|clip)/.test(style.overflowX + style.overflowY)) clips.push(node.getBoundingClientRect());
      }
      if (getComputedStyle(element).textOverflow === "ellipsis" && element.scrollWidth > element.clientWidth + 0.5) failures.push(`ellipsis: ${element.textContent?.slice(0, 40)}`);
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        if (!text.textContent?.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(text);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
        if (!rects.length) failures.push(`unrendered: ${text.textContent.slice(0, 40)}`);
        for (const glued of text.textContent.matchAll(/\d+(?:[\s\u00a0]+→[\s\u00a0]+\d+)*[\s\u00a0]+(?:s|с|MB|МБ|тис\.)(?![\p{L}])|\d+[\s\u00a0]+→[\s\u00a0]+\d+|\d{1,3}(?:[\s\u00a0]\d{3})+(?!\d)/gu)) {
          const span = document.createRange(); span.setStart(text, glued.index); span.setEnd(text, glued.index + glued[0].length);
          const lines = new Set([...span.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)));
          if (lines.size > 1) failures.push(`split: «${glued[0].replace(/\u00a0/g, "⍽")}» across ${lines.size} lines`);
        }
        for (const rect of rects) {
          const inWindow = rect.left >= -0.5 && rect.top >= -0.5 && rect.right <= innerWidth + 0.5 && rect.bottom <= innerHeight + 0.5;
          const inClips = clips.every((clip) => rect.left >= clip.left - 0.5 && rect.right <= clip.right + 0.5 && rect.top >= clip.top - 0.5 && rect.bottom <= clip.bottom + 0.5);
          if (!inWindow || !inClips) { failures.push(`cut: ${text.textContent.slice(0, 40)}`); break; }
        }
      }
    }
    return failures;
  }, { scope, selector });
}

/** Scrolls each match into view in turn and gathers the cut text ranges of all of them. */
async function wholeEach(page: Page, scope: string, selector: string): Promise<string[]> {
  const count = await page.locator(`${scope} ${selector}`).count();
  const failures: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = page.locator(`${scope} ${selector}`).nth(index);
    await element.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
    const marker = `task-summary-check-${index}`;
    await element.evaluate((node, marker) => node.setAttribute("data-check", marker), marker);
    failures.push(...await wholeTextFailures(page, scope, `[data-check="${marker}"]`));
    await element.evaluate((node) => node.removeAttribute("data-check"));
  }
  return failures;
}

/** An answer link's hit rect: its drawn box on the desktop, 44 px round its line's middle on the phone (a positioned
    layer the box does not report). Lists the corners where a tap misses the link, whatever line runs under them. */
async function linkTarget(page: Page, selector: string) {
  return page.locator(selector).evaluate((link) => {
    const drawn = link.getBoundingClientRect();
    const middle = (drawn.top + drawn.bottom) / 2;
    const box = getComputedStyle(link, "::after").content === "none" ? drawn : new DOMRect(drawn.left, middle - 22, drawn.width, 44);
    const corners = [[box.left + 1, box.top + 1], [box.right - 1, box.top + 1], [box.left + 1, box.bottom - 1], [box.right - 1, box.bottom - 1]] as const;
    const name = (element: Element | null) => (element ? `${element.tagName.toLowerCase()}.${element.className}` : "none");
    const missed = corners.filter(([x, y]) => !link.contains(document.elementFromPoint(x, y))).map(([x, y]) => `${Math.round(x)},${Math.round(y)} ${name(document.elementFromPoint(x, y))}`);
    return { width: box.width, height: box.height, missed };
  });
}

/** The shown timeline's rhythm, from text ranges: the gap from each row's last line to the next row's first, and on
    the phone the 44 px open rows whose corners a neighbouring row takes. */
async function timelineRhythm(page: Page, scope: string) {
  return page.locator(`${scope} section.chronology`).evaluate((section) => {
    const lines = (element: Element) => {
      const rects: DOMRect[] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) { if (!text.textContent?.trim()) continue; const range = document.createRange(); range.selectNodeContents(text); rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0)); }
      return rects;
    };
    const rows = [...section.querySelectorAll<HTMLElement>("ol > li")];
    const gaps = rows.slice(1).map((row, index) => {
      const above = lines(rows[index]!);
      return { after: rows[index]!.dataset.chronologyEntry ?? "earlier", gap: Math.round((Math.min(...lines(row).map((rect) => rect.top)) - Math.max(...above.map((rect) => rect.bottom))) * 10) / 10 };
    });
    const stolen: string[] = [];
    for (const open of section.classList.contains("phone") ? section.querySelectorAll<HTMLElement>(".chronology-open") : []) {
      const row = open.closest("li")!;
      const box = open.getBoundingClientRect();
      if (box.height < 44) stolen.push(`${row.dataset.chronologyEntry}: ${box.height}px`);
      for (const [x, y] of [[box.left + 1, box.top + 1], [box.right - 1, box.top + 1], [box.left + 1, box.bottom - 1], [box.right - 1, box.bottom - 1]] as const) {
        /* A neighbouring row only: the screen's own fixed bars may cover a row near the window's edge. */
        const neighbour = document.elementFromPoint(x, y)?.closest("li");
        if (neighbour && neighbour !== row && section.contains(neighbour)) stolen.push(`${row.dataset.chronologyEntry} at ${Math.round(x)},${Math.round(y)}: ${neighbour.dataset.chronologyEntry ?? "earlier"}`);
      }
    }
    return { gaps, stolen };
  });
}

/** The landed mark's ring, from its outline and box, against text ranges: the room left to the entry's own words
    on each side and to the neighbouring rows' words above and below. */
async function landedRing(page: Page, selector: string) {
  return page.locator(selector).evaluate((node) => {
    const lines = (element: Element | null) => {
      const rects: DOMRect[] = [];
      if (!element) return rects;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) { if (!text.textContent?.trim()) continue; const range = document.createRange(); range.selectNodeContents(text); rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0)); }
      return rects;
    };
    const style = getComputedStyle(node);
    const offset = parseFloat(style.outlineOffset), width = parseFloat(style.outlineWidth);
    const box = node.getBoundingClientRect();
    const inner = { left: box.left - offset, right: box.right + offset, top: box.top - offset, bottom: box.bottom + offset };
    const outer = { top: inner.top - width, bottom: inner.bottom + width };
    const own = lines(node);
    const above = lines(node.previousElementSibling), below = lines(node.nextElementSibling);
    const round = (value: number) => Math.round(value * 10) / 10;
    return {
      left: round(Math.min(...own.map((rect) => rect.left)) - inner.left), right: round(inner.right - Math.max(...own.map((rect) => rect.right))),
      top: round(Math.min(...own.map((rect) => rect.top)) - inner.top), bottom: round(inner.bottom - Math.max(...own.map((rect) => rect.bottom))),
      above: above.length ? round(outer.top - Math.max(...above.map((rect) => rect.bottom))) : null,
      below: below.length ? round(Math.min(...below.map((rect) => rect.top)) - outer.bottom) : null,
    };
  });
}

export async function captureTaskSummaryFrames(browser: Browser, base: string, out: string, phone: boolean) {
  const { translate } = await import("@/lib/i18n");
  fs.mkdirSync(out, { recursive: true });
  const readings: unknown[] = [];
  const widths = phone ? [390, 430] : [1440, 1100, 820];
  for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of widths) {
    const data = taskSummaryResponse(lang);
    const word = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(lang, key, vars as never);
    const viewport = { width, height: phone ? (width === 430 ? 932 : 844) : width === 820 ? 900 : width === 1100 ? 800 : 900 };
    const context = await browser.newContext({ viewport, colorScheme: theme, reducedMotion: "reduce", timezoneId: "Europe/Kyiv", ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    /* The orchestrator's seat starts folded, so the board is what the first screen shows. */
    await context.addInitScript(({ lang, theme }) => {
      localStorage.setItem("llv_lang", lang); localStorage.setItem("llv-theme", theme);
      localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: null, collapsed: { atlas: true }, placement: "top", width: null }));
    }, { lang, theme });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date(TASK_SUMMARY_NOW));
    const name = `${phone ? "phone" : "desktop"}-${width}-${lang}-${theme}`;
    try {
      await page.goto(`${base}?scenario=task-summary&lang=${lang}#p=atlas`);
      await page.evaluate((theme) => document.documentElement.setAttribute("data-theme", theme), theme);
      const scopeOf = (id: string) => (phone ? "[data-phone-task-body]" : `[data-kanban-card="task:${id}"]`);
      const openTask = async (id: string) => {
        if (!phone) {
          const card = page.locator(`${scopeOf(id)}[data-collapsed="0"]`);
          await card.waitFor({ state: "attached" });
          /* A narrow board shows one column at a time: its tab brings the card's column. */
          if (!(await card.isVisible())) await page.locator(`.tabs-nav [data-tab="${data.tasks.find((task) => task.id === id)!.status}"]`).first().click();
          await card.waitFor();
          return;
        }
        if (await page.locator("[data-phone-task-body]").count()) { await page.locator("[data-mobile2-back]").first().click(); await page.locator("[data-phone-task-body]").waitFor({ state: "detached" }); }
        await page.locator(`[data-phone-card="task:${id}"]`).click();
        await page.locator("[data-phone-task-body]").waitFor();
      };
      const reading: Record<string, unknown> = { lang, theme, width, phone };

      /* «t-csv»: the stage's summary with what is left, the older note hidden. */
      await openTask("t-csv");
      const csv = scopeOf("t-csv");
      const panel = page.locator(`${csv} [data-task-summary]`);
      await panel.waitFor();
      if (!phone) await page.locator(csv).evaluate((node) => node.scrollIntoView({ block: "start", inline: "nearest" }));
      expect(await panel.locator("[data-task-summary-by]").innerText()).toMatch(new RegExp(`^${word("taskSummary.by", { who: "Deploy", time: "" }).replace(/[·\s]+$/, "")} · \\d{2}:\\d{2}$`));
      expect(await panel.locator("[data-task-summary-headline]").innerText()).toBe(data.tasks[0]!.summary!.headline);
      expect(await panel.locator("[data-task-summary-left]").innerText()).toStartWith(word("taskSummary.left"));
      expect(await page.locator(`${csv} [data-task-note]`).count()).toBe(0);
      /* On the phone the panel is the first group under the title. */
      if (phone) expect(await page.locator("[data-phone-task-groups] > :first-child").getAttribute("data-task-summary")).toBe("");
      else expect(await page.locator(`${csv} [data-describe-head]`).innerText()).toBe(word("mobile2.task.description"));
      /* Its headline's first line ends on the first screen, before anything scrolls. */
      const firstLine = await panel.locator("[data-task-summary-headline]").evaluate((node) => {
        const range = document.createRange(); range.selectNodeContents(node);
        const rect = [...range.getClientRects()].find((entry) => entry.width > 0)!;
        return { top: rect.top, bottom: rect.bottom, innerHeight };
      });
      expect(firstLine.bottom).toBeLessThanOrEqual(firstLine.innerHeight);
      const surface = await panel.evaluate((node) => {
        const probe = document.createElement("div"); probe.style.background = "var(--surface-well)"; document.body.append(probe);
        const well = getComputedStyle(probe).backgroundColor; probe.remove();
        return { background: getComputedStyle(node).backgroundColor, well, radius: getComputedStyle(node).borderTopLeftRadius, headlineWeight: getComputedStyle(node.querySelector("[data-task-summary-headline]")!).fontWeight };
      });
      expect(surface.background).toBe(surface.well);
      expect(surface.background).not.toBe("rgba(0, 0, 0, 0)");
      expect(Number(surface.headlineWeight)).toBeGreaterThanOrEqual(600);
      await page.screenshot({ path: path.join(out, `${name}-csv-top.png`) });
      const summaryCuts = await wholeEach(page, csv, "[data-task-summary] p, [data-task-summary] .task-summary-by");

      /* Its timeline, folded as a returning person first sees it: the refresh lane's start answers the update
         from main, which «Earlier · N» keeps out of sight; its second refresh answers its review. */
      const entry = (key: string) => page.locator(`${csv} [data-chronology-entry="${key}"]`);
      const after = (label: string) => `${word(label === "update" ? "chronology.afterUpdate" : "chronology.answers", { label: label === "update" ? word("chronology.updateLink") : label })}`;
      const lane = entry("p-refresh:started");
      await lane.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
      const hiddenBefore = Number(await page.locator(`${csv} section.chronology`).getAttribute("data-chronology-hidden"));
      expect(hiddenBefore).toBeGreaterThan(0);
      expect(await entry("p-export:merge:update:0").count()).toBe(0);
      expect(await lane.locator("[data-chronology-result]").innerText()).toBe(after("update"));
      expect(await lane.getAttribute("class")).toContain("answers");
      const refreshFix = entry("p-refresh:refresh:attempt:2");
      const refreshLine = await refreshFix.locator("[data-chronology-result]").innerText();
      /* In uk the result goes on in lowercase after the colon; en keeps the capital. */
      const lower = (text: string) => (lang === "uk" ? text[0]!.toLowerCase() + text.slice(1) : text);
      expect(refreshLine).toBe(`${after("Review · 1")}: ${lower(data.texts.refreshFix)}`);
      const rule = await refreshFix.locator(".chronology-what").evaluate((node) => { const style = getComputedStyle(node, "::before"); return { width: style.width, background: style.backgroundColor }; });
      expect(rule.width).toBe("2px");
      expect(await entry("p-refresh:review:attempt:2").evaluate((node) => getComputedStyle(node.querySelector(".chronology-what")!, "::before").content)).toBe("none");
      const link = lane.locator("[data-chronology-answers]");
      const linkBox = await linkTarget(page, `${csv} [data-chronology-entry="p-refresh:started"] [data-chronology-answers]`);
      if (phone) { expect(linkBox.height).toBeGreaterThanOrEqual(44); expect(linkBox.width).toBeGreaterThanOrEqual(44); expect(linkBox.missed).toEqual([]); }
      /* The entry's words start on its time's line and its result line sits right under them; the next entry starts
         visibly further down. On the phone the open button keeps 44 px with the result line inside it: a tap on the
         result's words opens the entry, and the result's link keeps a whole 44 px of its own. */
      const row = await refreshFix.evaluate((node) => {
        /* Text rects only: an inline-block link's padded box starts above its line. */
        const lines = (element: Element) => {
          const rects: DOMRect[] = [];
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) { const range = document.createRange(); range.selectNodeContents(text); rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0)); }
          return rects.sort((one, two) => one.top - two.top);
        };
        const open = node.querySelector<HTMLElement>(".chronology-open")!;
        const result = node.querySelector<HTMLElement>("[data-chronology-result]")!;
        const box = open.getBoundingClientRect();
        const words = lines(open);
        const resultLines = lines(result);
        const next = node.nextElementSibling ? lines(node.nextElementSibling.querySelector(".chronology-what")!)[0]! : null;
        /* The result's plain words, before its link, probed where a finger lands. */
        const plain = resultLines[0]!;
        const hit = (x: number, y: number) => document.elementFromPoint(x, y);
        return {
          resultLines: resultLines.length,
          time: lines(node.querySelector(".chronology-time")!)[0]!.top, words: words[0]!.top,
          gap: resultLines[0]!.top - words[words.length - 1]!.bottom,
          nextGap: next ? next.top - resultLines[resultLines.length - 1]!.bottom : null,
          resultTop: resultLines[0]!.top, bottom: box.bottom, target: box.height,
          plainOpens: open.contains(hit(plain.left + 2, (plain.top + plain.bottom) / 2)),
        };
      });
      const resultLink = await linkTarget(page, `${csv} [data-chronology-entry="p-refresh:refresh:attempt:2"] [data-chronology-answers]`);
      expect(Math.abs(row.words - row.time)).toBeLessThanOrEqual(2);
      expect(row.gap).toBeGreaterThanOrEqual(-0.5);
      expect(row.gap).toBeLessThanOrEqual(6);
      expect(row.nextGap).not.toBeNull();
      expect(row.nextGap!).toBeGreaterThan(row.gap + 2);
      if (phone) {
        expect(row.target).toBeGreaterThanOrEqual(44);
        expect(row.nextGap!).toBeGreaterThanOrEqual(Math.max(12, 2 * row.gap));
        expect(row.plainOpens).toBe(true);
        expect(resultLink.height).toBeGreaterThanOrEqual(44);
        expect(resultLink.width).toBeGreaterThanOrEqual(44);
        expect(resultLink.missed).toEqual([]);
      } else {
        expect(row.resultTop - row.bottom).toBeGreaterThanOrEqual(-0.5);
        expect(row.resultTop - row.bottom).toBeLessThanOrEqual(4);
      }
      await page.screenshot({ path: path.join(out, `${name}-csv-timeline.png`) });
      const foldedCuts = await wholeEach(page, csv, "[data-chronology-result]");
      /* The link opens the fold over the update it names, brings it into view and focuses it. */
      await link.click();
      await entry("p-export:merge:update:0").waitFor();
      await page.waitForFunction(() => document.activeElement?.closest("[data-chronology-entry]")?.getAttribute("data-chronology-entry") === "p-export:merge:update:0");
      /* It lands in the middle of its scroller, whole and at least 48 px from either visible edge, and carries
         the focus ring and the well tint. */
      const target = await entry("p-export:merge:update:0").evaluate((node) => {
        let scroller = node.parentElement;
        while (scroller && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
        const frame = scroller?.getBoundingClientRect();
        const top = Math.max(frame?.top ?? 0, 0);
        const bottom = Math.min(frame?.bottom ?? innerHeight, innerHeight);
        const range = document.createRange(); range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
        const probe = document.createElement("div"); probe.style.background = "var(--surface-well)"; document.body.append(probe);
        const well = getComputedStyle(probe).backgroundColor; probe.remove();
        const style = getComputedStyle(node);
        return {
          fromTop: Math.min(...rects.map((rect) => rect.top)) - top, fromBottom: bottom - Math.max(...rects.map((rect) => rect.bottom)),
          landed: node.hasAttribute("data-chronology-landed"), outline: `${style.outlineStyle} ${style.outlineWidth}`, background: style.backgroundColor, well,
        };
      });
      expect(target.fromTop).toBeGreaterThanOrEqual(48);
      expect(target.fromBottom).toBeGreaterThanOrEqual(48);
      expect(target.landed).toBe(true);
      expect(target.outline).toBe("solid 2px");
      expect(target.background).toBe(target.well);
      expect(await page.locator(`${csv} section.chronology`).getAttribute("data-chronology-hidden")).toBe("0");
      /* The ring clears the entry's own words by 4 px on either side and a pixel above and below, and the
         neighbouring rows' words by 2 px. */
      const ring = await landedRing(page, `${csv} [data-chronology-entry="p-export:merge:update:0"]`);
      expect(Math.min(ring.left, ring.right)).toBeGreaterThanOrEqual(4);
      expect(Math.min(ring.top, ring.bottom)).toBeGreaterThanOrEqual(1);
      expect(Math.min(ring.above ?? 99, ring.below ?? 99)).toBeGreaterThanOrEqual(2);
      await page.screenshot({ path: path.join(out, `${name}-csv-link.png`) });
      /* The mark lasts while the entry holds focus. */
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(await page.locator(`${csv} [data-chronology-landed]`).count()).toBe(0);
      /* Unfolded: the build retried after its lost host and the fix answering the first review. */
      const fix = entry("p-export:fix:attempt:1");
      const fixLine = await fix.locator("[data-chronology-result]").innerText();
      expect(fixLine).toBe(`${after("Review · 1")}: ${lower(data.texts.fixResult)}`);
      expect(await entry("p-export:build:attempt:2").locator("[data-chronology-result]").innerText()).toStartWith(`${word("chronology.retryOf", { label: "Build · 1" })}: `);
      await fix.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
      await page.screenshot({ path: path.join(out, `${name}-csv-unfolded.png`) });
      /* One gap between every pair of rows, whatever a row carries and whatever follows it, clearly wider than an
         entry's heading-to-result gap; on the phone no row's 44 px open target loses a corner to a neighbour. */
      const rhythm = await timelineRhythm(page, csv);
      const spread = rhythm.gaps.map((entry) => entry.gap);
      expect(Math.max(...spread) - Math.min(...spread)).toBeLessThanOrEqual(2);
      expect(Math.min(...spread)).toBeGreaterThan(row.gap + 2);
      expect(rhythm.stolen).toEqual([]);
      const timelineCuts = [...foldedCuts, ...await wholeEach(page, csv, "[data-chronology-result]")];
      Object.assign(reading, { csv: { by: await panel.locator("[data-task-summary-by]").innerText(), firstLine, surface, refreshLine, fixLine, rule, row, link: linkBox, resultLink, hiddenBefore, target, ring, rhythm, summaryCuts, timelineCuts } });
      expect(summaryCuts).toEqual([]);
      expect(timelineCuts).toEqual([]);

      /* «t-long»: the longest summary, written by the orchestrator, whole; the newer note shows beside it; the running fix answers its review and has no line yet. */
      await openTask("t-long");
      const long = scopeOf("t-long");
      const longPanel = page.locator(`${long} [data-task-summary]`);
      await longPanel.waitFor();
      if (!phone) await page.locator(long).evaluate((node) => node.scrollIntoView({ block: "start", inline: "nearest" }));
      expect(await longPanel.locator("[data-task-summary-by]").innerText()).toStartWith(word("taskSummary.by", { who: word("taskSummary.who.seat"), time: "" }).replace(/[·\s]+$/, ""));
      expect(await longPanel.locator("[data-task-summary-text]").innerText()).toBe(data.texts.longText);
      expect(await page.locator(`${long} [data-task-note]`).count()).toBeGreaterThan(0);
      const running = page.locator(`${long} [data-chronology-entry="p-long:running:fix:1"]`);
      expect(await running.locator("[data-chronology-result]").innerText()).toBe(word("chronology.answers", { label: "Review" }));
      const longFirst = await longPanel.locator("[data-task-summary-headline]").evaluate((node) => {
        const range = document.createRange(); range.selectNodeContents(node);
        return [...range.getClientRects()].find((entry) => entry.width > 0)!.bottom <= innerHeight;
      });
      expect(longFirst).toBe(true);
      await page.screenshot({ path: path.join(out, `${name}-long.png`) });
      const longCuts = await wholeEach(page, long, "[data-task-summary] p, [data-chronology-result]");
      expect(longCuts).toEqual([]);

      /* «t-plain»: nothing written, nothing drawn. */
      await openTask("t-plain");
      const plain = scopeOf("t-plain");
      await page.locator(plain).first().waitFor();
      expect(await page.locator(`${plain} [data-task-summary]`).count()).toBe(0);
      expect(await page.locator(`${plain} [data-describe-head]`).count()).toBe(0);
      expect(await page.locator(`${plain} [data-chronology-result]`).count()).toBe(0);
      Object.assign(reading, { long: { by: await page.locator("[data-task-summary-by]").count(), longCuts }, plain: { panel: 0 } });
      expect(errors).toEqual([]);
      readings.push(reading);
    } catch (error) {
      await page.screenshot({ path: path.join(out, `failure-${name}.png`), fullPage: true }).catch(() => undefined);
      throw error;
    } finally { await context.close(); }
  }
  const sourceDigests = Object.fromEntries([
    "src/components/tasks/TaskSummaryPanel.tsx", "src/components/kanban/TaskChronology.tsx", "src/components/kanban/taskChronologyModel.ts",
    "src/components/kanban/KanbanCard.tsx", "src/components/mobile/MobileTaskScreen.tsx", "src/components/kanban/kanbanBoard.css",
    "src/lib/i18n/en.ts", "src/lib/i18n/uk.ts", "src/components/kanban/issue1695BrowserHarness.ts",
  ].map((file) => [file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]));
  const record = JSON.stringify({ clock: new Date(TASK_SUMMARY_NOW).toISOString(), sourceDigests, readings }, null, 2) + "\n";
  fs.writeFileSync(path.join(out, "readings.json"), record);
  fs.mkdirSync("evidence/task-summary", { recursive: true });
  fs.writeFileSync(`evidence/task-summary/${phone ? "phone" : "desktop"}.json`, record);
}

/** The task summary and timeline prototype v2
 * (docs/design/task-timeline/prototype-v2/): three visual treatments of one
 * structure over the real board card and phone task screen, each variant at
 * every width the brief names (and 820 px between them) in both languages and
 * themes. Each frame is whole: the viewport grows until nothing scrolls inside
 * the card's column or the task screen. The readings say where the summary's
 * first line ends at the named viewport before it grows, and that no added
 * text is cut sideways, clipped by a scroller or ended in an ellipsis. */
export async function captureTaskTimelinePrototype(browser: Browser, base: string, out: string, phone: boolean) {
  const widths = phone ? [390] : [1440, 820];
  const readings: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const shots: Array<{ variant: number; width: number; lang: "en" | "uk"; theme: "light" | "dark"; folded: boolean }> = [];
  for (const variant of [1, 2, 3]) for (const width of widths) for (const lang of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const) {
    shots.push({ variant, width, lang, theme, folded: false });
    if (width === widths[0] && lang === "uk" && theme === "light") shots.push({ variant, width, lang, theme, folded: true });
  }
  for (const width of widths) shots.push({ variant: 0, width, lang: "uk", theme: "light", folded: true });
  for (const shot of shots) {
    const { variant, width, lang, theme, folded } = shot;
    const height = phone ? 844 : 900;
    const name = `${variant ? `variant-${variant}` : "today"}-${width}-${lang}-${theme}${folded && variant ? "-folded" : ""}`;
    const url = `${base}?variant=${variant}&device=${phone ? "phone" : "desktop"}&lang=${lang}&theme=${theme}${folded ? "&fold=1" : ""}`;
    const { context, page, pageErrors } = await openFixture(browser, url, { width, height }, theme, lang, "reduce", phone, phone ? 2 : 1);
    try {
      const card = phone ? "[data-phone-task-body]" : '[data-kanban-card="task:t-csv"][data-collapsed="0"]';
      await page.locator(card).waitFor({ timeout: 30_000 });
      if (variant) {
        await page.locator("[data-proto-summary]").waitFor({ timeout: 30_000 });
        await page.locator("[data-proto-timeline]").waitFor({ timeout: 30_000 });
      }
      await page.evaluate(() => document.fonts.ready);
      /* The narrow board scrolls sideways: bring the card's column wholly into view first. */
      if (!phone) await page.evaluate((selector) => {
        const element = document.querySelector(selector);
        element?.scrollIntoView({ block: "start", inline: "end" });
        for (let node = element?.parentElement; node; node = node.parentElement) {
          if (/(auto|scroll)/.test(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth) node.scrollLeft = node.scrollWidth;
        }
      }, card);
      await page.waitForTimeout(150);
      /* At the named viewport, before it grows: where the summary's first line ends. */
      const first = await page.evaluate((selector) => {
        const summary = document.querySelector("[data-proto-summary]");
        const lead = summary?.querySelector("[data-proto-summary-headline], [data-proto-summary-lead]") ?? summary;
        const node = lead ? document.createTreeWalker(lead, NodeFilter.SHOW_TEXT).nextNode() : null;
        if (!node) return null;
        const range = document.createRange(); range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
        const top = summary!.getBoundingClientRect().top;
        const cardTop = document.querySelector(selector)!.getBoundingClientRect().top;
        return { summaryTop: top, cardTop, firstLineBottom: rects[0]?.bottom ?? null, innerHeight, innerWidth };
      }, card);
      if (variant && first && (first.firstLineBottom === null || first.firstLineBottom > first.innerHeight || first.summaryTop < 0)) failures.push(`${name}: the summary's first line is not on the first screen (${JSON.stringify(first)})`);
      /* Grow the viewport until no ancestor of the card scrolls. */
      let grown = height;
      for (let round = 0; round < 4; round++) {
        const extra = await page.evaluate((selector) => {
          let most = 0;
          for (let node = document.querySelector(selector); node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (/(auto|scroll)/.test(style.overflowY)) most = Math.max(most, node.scrollHeight - node.clientHeight);
          }
          return most;
        }, card);
        if (extra <= 0) break;
        grown += extra + 1;
        await page.setViewportSize({ width, height: grown });
        await page.waitForTimeout(100);
      }
      /* Every text range in what the prototype added, and in the timeline: whole, on the page, never cut by a scroller or an ellipsis. */
      const cut = await page.evaluate(() => {
        const problems: string[] = [];
        const scopes = document.querySelectorAll("[data-proto-summary], [data-proto-timeline], [data-proto-header]");
        for (const scope of scopes) {
          const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            const words = node.textContent?.trim();
            if (!words) continue;
            const range = document.createRange(); range.selectNodeContents(node);
            for (const rect of range.getClientRects()) {
              if (rect.width === 0 || rect.height === 0) continue;
              if (rect.left < -0.5 || rect.right > innerWidth + 0.5 || rect.top < -0.5 || rect.bottom > innerHeight + 0.5) problems.push(`«${words.slice(0, 40)}» leaves the viewport (${Math.round(rect.left)},${Math.round(rect.top)}–${Math.round(rect.right)},${Math.round(rect.bottom)})`);
              for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent);
                if (!/(auto|scroll|hidden|clip)/.test(style.overflow + style.overflowX + style.overflowY)) continue;
                const box = parent.getBoundingClientRect();
                if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) problems.push(`«${words.slice(0, 40)}» is clipped by ${parent.className || parent.tagName}`);
              }
            }
            const element = node.parentElement!;
            if (getComputedStyle(element).textOverflow === "ellipsis" && element.scrollWidth > element.clientWidth + 0.5) problems.push(`«${words.slice(0, 40)}» ends in an ellipsis`);
          }
        }
        for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-proto-why-link]")) {
          if (!document.getElementById(link.getAttribute("href")!.slice(1))) problems.push(`link «${link.textContent}» points at no entry`);
        }
        /* A figure is said once per frame: the chunk size, the pause sequence and the unchanged format live in the summary alone. */
        const said = [...document.querySelectorAll("[data-proto-summary], [data-proto-timeline]")].map((scope) => scope.textContent ?? "").join("\n");
        const figures: Record<string, RegExp> = { chunk: /5[\u00a0 ,]000/g, pauses: /1\u00a0→\u00a02\u00a0→\u00a04/g, format: /format|формат/gi };
        const saidOnce = Object.fromEntries(Object.entries(figures).map(([figure, pattern]) => [figure, (said.match(pattern) ?? []).length]));
        for (const [figure, count] of Object.entries(saidOnce)) if (count > 1) problems.push(`the ${figure} figure is said ${count} times in one frame`);
        /* The pause sequence never breaks across lines, and a uk result after the reason's colon continues in lowercase. */
        for (const note of document.querySelectorAll("[data-proto-summary], [data-proto-timeline]")) {
          const walker = document.createTreeWalker(note, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            const match = /\d\u00a0→\u00a0\d\u00a0→\u00a0\d\u00a0\S+/.exec(node.textContent ?? "");
            if (!match) continue;
            const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
            const tops = new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)));
            if (tops.size > 1) problems.push(`«${match[0]}» breaks across ${tops.size} lines`);
          }
        }
        if (document.documentElement.lang === "uk") for (const note of document.querySelectorAll("[data-proto-note]")) {
          const capital = /: ([А-ЯІЇЄҐ][а-яіїєґ’]+)/u.exec(note.textContent ?? "");
          if (capital) problems.push(`«${capital[1]}» opens with a capital after the reason's colon`);
        }
        /* The timeline's entries that carry a stage's line: how many lines each takes. */
        const lines = [...document.querySelectorAll("[data-proto-note]")].map((note) => {
          const range = document.createRange(); range.selectNodeContents(note);
          return new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top))).size;
        });
        const summary = document.querySelector("[data-proto-summary]")?.getBoundingClientRect();
        const timeline = document.querySelector("[data-proto-timeline]")?.getBoundingClientRect();
        return { problems, noteLines: lines, saidOnce, summaryHeight: summary ? Math.round(summary.height) : null, timelineHeight: timeline ? Math.round(timeline.height) : null };
      });
      for (const problem of cut.problems) failures.push(`${name}: ${problem}`);
      if (pageErrors.length) failures.push(`${name}: page errors ${pageErrors.join(" | ")}`);
      /* The phone at its own density (2×), the desktop at 1. */
      await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true, scale: phone ? "device" : "css" });
      readings.push({ name, variant, width, lang, theme, folded, viewport: { width, height: grown }, first, noteLines: cut.noteLines, saidOnce: cut.saidOnce, summaryHeight: cut.summaryHeight, timelineHeight: cut.timelineHeight });
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      await page.screenshot({ path: path.join(out, `${name}-failed.png`) }).catch(() => {});
    } finally {
      await context.close();
    }
  }
  const sources = ["docs/design/task-timeline/prototype-v2/prototype.fixture.tsx", "docs/design/task-timeline/prototype-v2/prototype.styles.ts"];
  const sourceDigests = Object.fromEntries(sources.map((file) => [file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]));
  const record = JSON.stringify({ capturedAt: new Date().toISOString(), sourceDigests, readings, failures }, null, 2) + "\n";
  fs.writeFileSync(path.join(out, "readings.json"), record);
  fs.mkdirSync("evidence/task-timeline-v2", { recursive: true });
  fs.writeFileSync(`evidence/task-timeline-v2/${phone ? "phone" : "desktop"}.json`, record);
  expect(failures).toEqual([]);
}

/* docs/design/model-icon-motion-brief.md, variant B: a stage's model glyph moves
   only while its agent works, at the pace of the tier its conversation applied,
   over src/components/kanban/modelGlyphMotion.fixture.tsx on the desktop board
   (its pills, an opened card's graph and the Stages sheet) or the phone's board.
   Records frames in both languages and themes, the brief's checks, an angle
   trace per turning glyph, phase strips and the properties each turning glyph
   animates. */
type MotionTier = "ordinary" | "fast" | "ultra";
type MotionExpect = { active: boolean; tier: MotionTier };
const MOTION_WAITING = ["t-provision:verify", "t-spawn:build", "t-cpu:review", "t-paused:build"];
const MOTION_STILL_LIVE = ["t-idle:build", "t-commit:design"];

/** Every glyph on the page, keyed by its card and stage, with its running animations. */
function readMotionGlyphs() {
  return [...document.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => {
    const stage = glyph.closest<HTMLElement>("[data-stage]")?.dataset.stage ?? glyph.closest<HTMLElement>("[data-stage-open]")?.dataset.stageOpen ?? null;
    const card = glyph.closest<HTMLElement>("[data-kanban-card], [data-phone-card]");
    const sheet = glyph.closest<HTMLElement>("[data-stages-sheet]");
    const task = sheet ? (sheet.dataset.stagesSheet ?? "").replace(/^p-/, "") : (card?.dataset.kanbanCard ?? card?.dataset.phoneCard ?? "").replace(/^task:/, "");
    const animations = glyph.getAnimations({ subtree: true })
      .filter((animation) => animation.playState === "running" || animation.playState === "paused")
      .map((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target as Element | null;
        const pseudo = (animation.effect as KeyframeEffect | null)?.pseudoElement ?? null;
        return {
          name: (animation as CSSAnimation).animationName, state: animation.playState, duration: Number(animation.effect?.getComputedTiming().duration ?? 0),
          on: pseudo ? `::${pseudo.replace(/^::?/, "")}` : target === glyph.firstElementChild ? "svg" : (target?.getAttribute("class") ?? target?.tagName ?? ""),
        };
      });
    const box = glyph.getBoundingClientRect();
    const r = (value: number) => Math.round(value * 10) / 10;
    return {
      key: task && stage ? `${task}:${stage}` : null, kind: glyph.dataset.glyph ?? null, reading: glyph.dataset.glyphState ?? null, tier: glyph.dataset.tier ?? null,
      place: sheet ? "sheet" : glyph.closest(".pnode") ? "node" : glyph.closest(".pb-pill") ? "pill" : "other",
      halo: Number(getComputedStyle(glyph, "::before").opacity), filter: getComputedStyle(glyph.firstElementChild!).filter,
      box: { x: r(box.x), y: r(box.y), w: r(box.width), h: r(box.height) },
      animations,
    };
  });
}

/** Text that overlaps a glyph's box: every text range on the page against every glyph. */
function readGlyphTextOverlaps() {
  const glyphs = [...document.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => ({ glyph, box: glyph.getBoundingClientRect(), stage: glyph.closest<HTMLElement>("[data-stage], [data-stage-open]")?.getAttribute("data-stage") ?? "?" }));
  /* Text counts only where it is drawn on top: a sheet's glyph over board text
     the sheet itself covers hides nothing. */
  const shown = (text: Element, glyph: HTMLElement, x: number, y: number) => {
    const before = glyph.style.visibility;
    glyph.style.visibility = "hidden";
    const top = document.elementFromPoint(x, y);
    glyph.style.visibility = before;
    return Boolean(top && (top === text || text.contains(top) || top.contains(text)));
  };
  const hits: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const words = node.textContent?.trim();
    if (!words || node.parentElement?.closest(".mglyph")) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      for (const glyph of glyphs) {
        const b = glyph.box;
        if (!(rect.left < b.right - 0.5 && rect.right > b.left + 0.5 && rect.top < b.bottom - 0.5 && rect.bottom > b.top + 0.5)) continue;
        const x = (Math.max(rect.left, b.left) + Math.min(rect.right, b.right)) / 2, y = (Math.max(rect.top, b.top) + Math.min(rect.bottom, b.bottom)) / 2;
        if (shown(node.parentElement!, glyph.glyph, x, y)) hits.push(`${glyph.stage} under «${words.slice(0, 30)}»`);
      }
    }
  }
  return hits;
}

/** The turning boxes' angles, read from their computed transform each frame. */
function traceGlyphAngles(ms: number) {
  return new Promise<{ frames: number[]; glyphs: Record<string, { t: number; deg: number }[]> }>((resolve) => {
    const svgs = [...document.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]:is(.g-sol, .g-astra, .g-opus)')].map((glyph, index) => ({
      key: `${glyph.dataset.glyph}#${index}:${glyph.dataset.tier}`,
      svg: glyph.firstElementChild as Element,
    }));
    const glyphs: Record<string, { t: number; deg: number }[]> = {};
    const frames: number[] = [];
    const start = performance.now();
    const step = (now: number) => {
      frames.push(now);
      for (const { key, svg } of svgs) {
        const transform = getComputedStyle(svg).transform;
        if (!transform || transform === "none") continue;
        const m = new DOMMatrixReadOnly(transform);
        (glyphs[key] ??= []).push({ t: now, deg: (Math.atan2(m.b, m.a) * 180) / Math.PI });
      }
      if (now - start < ms) requestAnimationFrame(step); else resolve({ frames, glyphs });
    };
    requestAnimationFrame(step);
  });
}

/** Degrees per second over a trace, unwrapped, by least squares; and the largest backward step. */
function angularSpeed(points: { t: number; deg: number }[]) {
  let previous = points[0]?.deg ?? 0;
  let turn = 0;
  let backward = 0;
  const unwrapped = points.map(({ t, deg }) => {
    let delta = deg - previous;
    if (delta < -180) { turn += 360; delta += 360; }
    if (delta > 180) { turn -= 360; delta -= 360; }
    if (delta < 0) backward = Math.min(backward, delta);
    previous = deg;
    return { t: t / 1000, deg: deg + turn };
  });
  const n = unwrapped.length;
  const mt = unwrapped.reduce((sum, p) => sum + p.t, 0) / n;
  const md = unwrapped.reduce((sum, p) => sum + p.deg, 0) / n;
  const slope = unwrapped.reduce((sum, p) => sum + (p.t - mt) * (p.deg - md), 0) / Math.max(1e-9, unwrapped.reduce((sum, p) => sum + (p.t - mt) ** 2, 0));
  return { degPerSecond: slope, samples: n, backward };
}

function quantiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! * 100) / 100 : null;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.length ? Math.round(sorted.at(-1)! * 100) / 100 : null };
}

export async function captureModelIconMotion(browser: Browser, base: string, out: string, phone: boolean) {
  const { GLYPH_TURN_MS } = await import("./modelGlyph");
  const { translate } = await import("@/lib/i18n");
  const failures: string[] = [];
  const readings: Record<string, unknown> = {};
  const fail = (name: string, problem: string) => failures.push(`${name}: ${problem}`);
  for (const dir of ["frames", "strips"]) fs.mkdirSync(path.join(out, dir), { recursive: true });
  const height = phone ? 844 : 900;
  const url = (theme: "light" | "dark", lang: "en" | "uk", extra = "") => `${base}?device=${phone ? "phone" : "desktop"}&lang=${lang}&theme=${theme}${extra}`;
  const ready = async (page: Page) => {
    await page.locator(".mglyph").first().waitFor({ timeout: 30_000 });
    if (!phone) await page.locator('[data-kanban-card="task:t-rework"] .pb-pills .mglyph').first().waitFor({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
  };
  /** Grows the viewport until no scroller on the page hides a card, so a frame holds every glyph. */
  const grow = async (page: Page, width: number) => {
    let grown = height;
    for (let round = 0; round < 4; round++) {
      const extra = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll<HTMLElement>("*")]
        .filter((node) => /(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.clientHeight > 0)
        .map((node) => node.scrollHeight - node.clientHeight)));
      if (extra <= 1) break;
      grown += extra + 2;
      await page.setViewportSize({ width, height: grown });
      await page.waitForTimeout(150);
    }
    return grown;
  };
  const casesOf = (page: Page) => page.evaluate(() => (window as unknown as { __motion: { cases: () => Array<{ id: string; expect: Record<string, MotionExpect> }> } }).__motion.cases());
  const ticksOf = (page: Page) => page.evaluate(() => (window as unknown as { __motion: { ticks: () => number } }).__motion.ticks());

  /** On one page: motion exactly where an agent works, its pace, the still and waiting readings, the box, the words, no overlap, no errors. */
  const checkPage = async (name: string, page: Page, lang: "en" | "uk", motion: "no-preference" | "reduce", pageErrors: string[]) => {
    const glyphs = await page.evaluate(readMotionGlyphs);
    const expectOf = new Map<string, MotionExpect>((await casesOf(page)).flatMap((entry) => Object.entries(entry.expect).map(([stage, expected]) => [`${entry.id}:${stage}`, expected] as const)));
    let moving = 0;
    for (const glyph of glyphs) {
      const expected = glyph.key ? expectOf.get(glyph.key) : undefined;
      if (!expected) { fail(name, `a ${glyph.kind} glyph (${glyph.key ?? "no stage"}) has no expectation`); continue; }
      const running = glyph.animations.filter((animation) => animation.state === "running");
      const figure = running.filter((animation) => animation.name !== "mg-halo");
      if (figure.length) moving += 1;
      const label = `${glyph.key}@${glyph.place}`;
      if (glyph.box.w !== 14 || glyph.box.h !== 14) fail(name, `${label} box is ${glyph.box.w}×${glyph.box.h}`);
      if (motion === "reduce") {
        if (running.length) fail(name, `${label} runs ${running.map((animation) => animation.name).join(",")} under reduced motion`);
        if (expected.active !== glyph.halo > 0) fail(name, `${label} halo ${glyph.halo} under reduced motion, working ${expected.active}`);
        continue;
      }
      if (!expected.active) {
        if (running.length) fail(name, `${label} is not working and runs ${running.map((animation) => animation.name).join(",")}`);
        if (glyph.halo !== 0) fail(name, `${label} is not working and keeps a halo (${glyph.halo})`);
        continue;
      }
      if (glyph.tier !== expected.tier) fail(name, `${label} draws tier ${glyph.tier}, wants ${expected.tier}`);
      if (!figure.length) fail(name, `${label} works and does not move`);
      if (glyph.kind === "sol" || glyph.kind === "astra" || glyph.kind === "opus") {
        const want = GLYPH_TURN_MS[expected.tier];
        const turn = running.find((animation) => animation.name === "mg-turn");
        if (!turn || turn.on !== "svg" || Math.abs(turn.duration - want) > 0.5) fail(name, `${label} turns ${turn ? `${turn.duration} ms on ${turn.on}` : "not at all"}, wants ${want} ms on its svg`);
        if (figure.some((animation) => animation.on !== "svg")) fail(name, `${label} still moves a child: ${figure.filter((animation) => animation.on !== "svg").map((animation) => animation.name).join(",")}`);
      } else {
        const pace = GLYPH_TURN_MS.ordinary / GLYPH_TURN_MS[expected.tier];
        const period = glyph.animations.find((entry) => entry.name === "mg-halo")?.duration ?? 0;
        for (const animation of figure) {
          const own = animation.name === "mg-spin" || animation.name === "mg-phase" ? 2 * period : period;
          if (!period || Math.abs(animation.duration - own / pace) > 1) fail(name, `${label} ${animation.name} runs ${animation.duration} ms, wants ${own / pace} ms`);
        }
      }
      const halo = running.find((animation) => animation.name === "mg-halo");
      if (!halo || halo.duration < 2_900) fail(name, `${label} halo ${halo ? `beats every ${halo.duration} ms` : "is not breathing"}`);
    }
    /* The board draws a lane waiting for a CPU slot as its queue line, without
       stage pills, so its queued stage has no glyph there; the mapping itself
       is pinned in kanbanModel.test.ts. */
    for (const key of [...[...expectOf].filter(([, expected]) => expected.active).map(([key]) => key), ...MOTION_WAITING.filter((key) => key !== "t-cpu:review"), ...MOTION_STILL_LIVE]) {
      if (!glyphs.some((glyph) => glyph.key === key)) fail(name, `${key} is not drawn`);
    }
    /* A stage before its agent exists, or paused, drains; a live stage whose agent is idle or committing keeps its colour. */
    for (const key of MOTION_WAITING) for (const glyph of glyphs.filter((entry) => entry.key === key)) {
      if (glyph.reading !== "waiting" || !glyph.filter.includes("saturate")) fail(name, `${key}@${glyph.place} reads ${glyph.reading} (${glyph.filter}), wants waiting`);
    }
    for (const key of MOTION_STILL_LIVE) for (const glyph of glyphs.filter((entry) => entry.key === key)) {
      if (glyph.reading !== "running" || glyph.filter !== "none") fail(name, `${key}@${glyph.place} reads ${glyph.reading} (${glyph.filter}), wants full colour`);
    }
    /* The preparing card keeps the product's own provisioning words. */
    const card = phone ? '[data-phone-card="task:t-provision"]' : '[data-kanban-card="task:t-provision"]';
    /* textContent: a card below the fold is not rendered, and its innerText is empty. */
    const said = ((await page.locator(card).first().textContent().catch(() => "")) ?? "").replace(/\s+/g, " ");
    const words = translate(lang, "pipelineState.provisioning");
    if (!phone && !said.includes(words)) fail(name, `the preparing card does not say «${words}»: «${said.slice(0, 160)}»`);
    const overlaps = await page.evaluate(readGlyphTextOverlaps);
    for (const overlap of overlaps) fail(name, `glyph under text: ${overlap}`);
    if (pageErrors.length) fail(name, `page errors ${pageErrors.join(" | ")}`);
    return { glyphs: glyphs.length, moving, overlaps: overlaps.length, preparing: said.slice(0, 200) };
  };

  /* Frames and the per-page checks: both languages and themes, at 1440 and 820 or at 390. */
  const widths = phone ? [390] : [1440, 820];
  for (const width of widths) for (const theme of ["light", "dark"] as const) for (const lang of ["uk", "en"] as const) {
    const name = `board-${width}-${theme}-${lang}`;
    const { context, page, pageErrors } = await openFixture(browser, url(theme, lang), { width, height }, theme, lang, "no-preference", phone, phone ? 2 : 1);
    try {
      await ready(page);
      const grown = await grow(page, width);
      readings[name] = { ...await checkPage(name, page, lang, "no-preference", pageErrors), viewport: { width, height: grown } };
      await page.screenshot({ path: path.join(out, "frames", `${name}.png`), fullPage: true, scale: phone ? "device" : "css" });
      /* The Stages sheet of the opened card: its stages' conversation headers. */
      if (!phone && width === widths[0]) {
        await page.locator('[data-open-stages="p-t-rework"]').first().click();
        await page.locator('[data-stages-sheet="p-t-rework"] .pane-head .mglyph').first().waitFor({ timeout: 15_000 });
        await page.waitForTimeout(400);
        const sheet = await checkPage(`${name}-sheet`, page, lang, "no-preference", pageErrors);
        const heads = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-stages-sheet] .pane-head .mglyph")].map((glyph) => `${glyph.closest<HTMLElement>("[data-stage]")?.dataset.stage}:${glyph.dataset.tier ?? glyph.dataset.glyphState}`));
        if (heads.length < 2) fail(`${name}-sheet`, `${heads.length} conversation headers draw a glyph`);
        readings[`${name}-sheet`] = { ...sheet, heads };
        await page.screenshot({ path: path.join(out, "frames", `${name}-sheet.png`), scale: "css" });
      }
    } catch (error) {
      fail(name, `${error instanceof Error ? error.message.split("\n")[0]! : String(error)}${pageErrors.length ? ` · page errors ${pageErrors.join(" | ")}` : ""}`);
      await page.screenshot({ path: path.join(out, "frames", `${name}-failed.png`) }).catch(() => {});
    } finally { await context.close(); }
    /* A scene that never draws makes every later reading meaningless. */
    if (Object.keys(readings).length === 0) { expect(failures).toEqual([]); return; }
  }

  /* Reduced motion; and the browser zoomed out and in. */
  for (const [name, motion, zoom] of [["reduced", "reduce", 1], ["zoom-80", "no-preference", 0.8], ["zoom-150", "no-preference", 1.5]] as const) {
    if (phone && zoom !== 1) continue;
    const width = Math.round(widths[0]! / zoom);
    const { context, page, pageErrors } = await openFixture(browser, url("light", "uk"), { width, height: Math.round(height / zoom) }, "light", "uk", motion, phone, (phone ? 2 : 1) * zoom);
    try {
      await ready(page);
      readings[name] = { ...await checkPage(name, page, "uk", motion, pageErrors), viewport: width };
    } catch (error) { fail(name, error instanceof Error ? error.message.split("\n")[0]! : String(error)); }
    finally { await context.close(); }
  }

  /* The measured pace, the phase through routine updates, and the product's holds. */
  {
    const name = `motion-${widths[0]}`;
    const { context, page, pageErrors } = await openFixture(browser, url("light", "uk"), { width: widths[0]!, height }, "light", "uk", "no-preference", phone, phone ? 2 : 1);
    try {
      await ready(page);
      const trace = await page.evaluate(traceGlyphAngles, 1_000);
      const intervals = trace.frames.slice(1).map((t, index) => t - trace.frames[index]!);
      const speeds: Record<string, unknown> = {};
      for (const [key, points] of Object.entries(trace.glyphs)) {
        const want = GLYPH_TURN_MS[key.split(":").at(-1) as MotionTier];
        const speed = angularSpeed(points);
        speeds[key] = { ...speed, wantDegPerSecond: 360_000 / want };
        if (!want || Math.abs(speed.degPerSecond - 360_000 / want) > 0.05 * 360_000 / want) fail(name, `${key} turns ${speed.degPerSecond.toFixed(1)}°/s, wants ${(360_000 / want).toFixed(1)}°/s`);
        if (speed.backward < 0) fail(name, `${key} stepped back ${speed.backward.toFixed(2)}°`);
      }
      if (Object.keys(trace.glyphs).length < 3) fail(name, `${Object.keys(trace.glyphs).length} turning glyphs traced`);
      /* Five routine updates: the same nodes, the same Animation objects, still running. */
      const before = await page.evaluate(() => {
        const held = [...document.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]')].map((glyph) => ({ glyph, animations: glyph.getAnimations({ subtree: true }) }));
        (window as unknown as { __held: unknown }).__held = held;
        return { count: held.length, animations: held.reduce((sum, entry) => sum + entry.animations.length, 0) };
      });
      const from = await ticksOf(page);
      await page.waitForFunction((start) => (window as unknown as { __motion: { ticks: () => number } }).__motion.ticks() >= start + 5, from, { timeout: 20_000 });
      const after = await page.evaluate(() => {
        const held = (window as unknown as { __held: { glyph: HTMLElement; animations: Animation[] }[] }).__held;
        let resets = 0; let detached = 0;
        for (const { glyph, animations } of held) {
          if (!glyph.isConnected) { detached += 1; continue; }
          const now = glyph.getAnimations({ subtree: true });
          for (const animation of animations) if (!now.includes(animation) || animation.playState !== "running") resets += 1;
          if (now.length !== animations.length) resets += Math.abs(now.length - animations.length);
        }
        return { resets, detached };
      });
      if (after.resets || after.detached) fail(name, `routine updates restarted ${after.resets} animations and replaced ${after.detached} glyphs`);
      const traceAfter = await page.evaluate(traceGlyphAngles, 500);
      const continuity: Record<string, number> = {};
      for (const [key, points] of Object.entries(traceAfter.glyphs)) {
        const speed = angularSpeed(points);
        continuity[key] = speed.backward;
        if (speed.backward < 0) fail(name, `${key} stepped back ${speed.backward.toFixed(2)}° after the updates`);
      }
      /* The product's holds pause every glyph animation, the turning box included. */
      const holds = await page.evaluate(() => {
        const result: Record<string, { paused: number; running: number }> = {};
        const count = (scope: ParentNode) => {
          const all = [...scope.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]')].flatMap((glyph) => glyph.getAnimations({ subtree: true }));
          return { paused: all.filter((animation) => animation.playState === "paused").length, running: all.filter((animation) => animation.playState === "running").length };
        };
        const root = document.documentElement;
        root.setAttribute("data-composer-focused", ""); result.composer = count(document); root.removeAttribute("data-composer-focused");
        const board = document.querySelector<HTMLElement>(".kb") ?? document.body;
        board.setAttribute("data-card-drag", ""); result.drag = count(document); board.removeAttribute("data-card-drag");
        const card = document.querySelector<HTMLElement>('.kb [data-kanban-card="task:t-astra-ultra"]');
        if (card) { card.setAttribute("data-layout-animating", "content"); result.layout = count(card); card.removeAttribute("data-layout-animating"); }
        result.released = count(document);
        return result;
      });
      for (const [hold, counts] of Object.entries(holds)) {
        if (hold === "released" ? counts.paused !== 0 || counts.running === 0 : counts.running !== 0 || counts.paused === 0) fail(name, `hold ${hold}: ${JSON.stringify(counts)}`);
      }
      if (pageErrors.length) fail(name, `page errors ${pageErrors.join(" | ")}`);
      readings[name] = { frameIntervals: quantiles(intervals), speeds, phase: { before, after, continuity }, holds };
    } catch (error) { fail(name, error instanceof Error ? error.message.split("\n")[0]! : String(error)); }
    finally { await context.close(); }
  }

  /* What turns: each Sol, Astra and Opus glyph at work runs exactly one
     animation besides its halo, on its svg, and that animation changes
     transform alone, the one property a browser can animate without
     restyling the page each frame. Chrome's RecalcStyleCount was tried as a
     measure and saw no main-thread SVG animation either, so no frame-cost
     claim rests on it. */
  if (!phone) {
    const name = "transform-only";
    const { context, page, pageErrors } = await openFixture(browser, url("light", "uk", "&updates=0"), { width: widths[0]!, height }, "light", "uk", "no-preference", false, 1);
    try {
      await ready(page);
      const turning = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]:is(.g-sol, .g-astra, .g-opus)')].map((glyph) => {
        const moving = glyph.getAnimations({ subtree: true }).filter((animation) => (animation.effect as KeyframeEffect | null)?.pseudoElement !== "::before");
        return {
          kind: glyph.dataset.glyph,
          tier: glyph.dataset.tier,
          animations: moving.map((animation) => {
            const effect = animation.effect as KeyframeEffect;
            const properties = [...new Set(effect.getKeyframes().flatMap((frame) => Object.keys(frame)).filter((key) => !["offset", "computedOffset", "easing", "composite"].includes(key)))];
            return { name: (animation as CSSAnimation).animationName, on: effect.target?.tagName.toLowerCase() ?? null, properties };
          }),
        };
      }));
      if (turning.length < 3) fail(name, `${turning.length} turning glyphs drawn`);
      for (const glyph of turning) {
        const [only, ...more] = glyph.animations;
        if (!only || more.length || only.on !== "svg" || only.properties.join() !== "transform") fail(name, `${glyph.kind} ${glyph.tier} runs ${JSON.stringify(glyph.animations)}`);
      }
      if (pageErrors.length) fail(name, `page errors ${pageErrors.join(" | ")}`);
      readings[name] = { turning };
    } catch (error) { fail(name, error instanceof Error ? error.message.split("\n")[0]! : String(error)); }
    finally { await context.close(); }
  }

  /* Phase strips: each turning glyph held at eight moments of the same clock,
     31.25 ms apart, at 4×. Per column ordinary turns 2.8°, fast 5.6° and
     ultra 22.5°, under the 45° at which Sol repeats and the 90° at which Astra does. */
  for (const theme of ["light", "dark"] as const) {
    const name = `strip-${widths[0]}-${theme}`;
    const { context, page } = await openFixture(browser, url(theme, "uk", "&updates=0"), { width: widths[0]!, height }, theme, "uk", "no-preference", phone, 4);
    try {
      await ready(page);
      await grow(page, widths[0]!);
      const marks = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]')].map((glyph, index) => {
        glyph.setAttribute("data-motion-strip", String(index));
        const box = glyph.getBoundingClientRect();
        return { index, tier: glyph.dataset.tier, kind: glyph.dataset.glyph, place: glyph.closest(".pnode") ? "node" : "pill", visible: box.top > 0 && box.bottom < innerHeight };
      }).filter((mark) => mark.visible));
      const rows = marks.filter((mark, index) => marks.findIndex((other) => other.kind === mark.kind && other.tier === mark.tier) === index);
      const tiles: { input: Buffer; top: number; left: number }[] = [];
      for (let step = 0; step < 8; step++) {
        await page.evaluate((at) => {
          for (const glyph of document.querySelectorAll<HTMLElement>('.mglyph[data-live="1"]')) {
            for (const animation of glyph.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = at; }
          }
        }, step * 31.25);
        for (const [row, mark] of rows.entries()) {
          const box = await page.locator(`[data-motion-strip="${mark.index}"]`).boundingBox();
          if (!box) continue;
          tiles.push({ input: await page.screenshot({ clip: { x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8 }, scale: "device" }), top: row * 96, left: step * 96 });
        }
      }
      await sharp({ create: { width: 8 * 96, height: Math.max(1, rows.length) * 96, channels: 4, background: theme === "dark" ? "#1b1d22" : "#ffffff" } })
        .composite(tiles).png().toFile(path.join(out, "strips", `${name}.png`));
      readings[name] = { rows: rows.map((mark) => `${mark.kind} ${mark.tier}`), columns: "0, 31.25 … 218.75 ms of one clock" };
    } catch (error) { fail(name, error instanceof Error ? error.message.split("\n")[0]! : String(error)); }
    finally { await context.close(); }
  }

  const sources = ["src/components/kanban/modelGlyphMotion.fixture.tsx", "src/components/kanban/modelGlyph.css", "src/components/kanban/modelGlyph.ts", "src/components/kanban/pipelineGraph.ts", "src/components/kanban/StageGlyph.tsx"];
  const sourceDigests = Object.fromEntries(sources.map((file) => [file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]));
  const files = fs.readdirSync(out, { recursive: true }).map(String).filter((file) => /\.png$/.test(file)).sort();
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ capturedAt: new Date().toISOString(), device: phone ? "phone" : "desktop", sourceDigests, files, readings, failures }, null, 2) + "\n");
  expect(failures).toEqual([]);
}

/**
 * A blocked seat recovery in the browser, on the surfaces the operator reads it
 * on, over `needsYouPanel.fixture.tsx?alarm=`: the delegatus project's seat
 * (`project`), Legatus's own screen (`legatus`) and Legatus's alarm on the
 * delegatus project's board (`board`) and on the Overview (`overview`), desktop or phone, both languages and
 * themes. Each frame records the exact visible text, the control labels and
 * sizes, and whether the alarm and its button lie whole on the first screen.
 * Then its action is clicked and the RESULT is read where the operator would
 * see it: Replace must leave the rotate draft drawn, on screen and not covered
 * (a draft present in the page but hidden by a folded seat fails), on the seat
 * the alarm names. Nothing may be written (no rotate, send or designation
 * request). The clock is fixed at 2026-12-05 10:00 UTC. `alarm=recovered`, a
 * seat that responds with messages left unconfirmed, must draw no panel on any
 * of the surfaces. A second set renders the Ukrainian counts 1 and 5
 * (`alarmCount=`), the plural forms the default fixture's 2 never reaches. A
 * third opens Legatus's screen with an incident open (`legatus=incident`)
 * while its recovery is lost: the incident section stays drawn and the seat's
 * word says «unresponsive», never the incident's word above the alarm.
 */
export async function captureSeatRecoveryAlarms(browser: Browser, base: string, out: string, phone: boolean, widths: number[],
  only: string[] = []) {
  fs.mkdirSync(out, { recursive: true });
  const readings: Record<string, unknown> = {};
  const failures: string[] = [];
  const alarms = ["unfinished", "failed", "recovered"] as const;
  /* The desktop's narrow case is the 1000 × 700 window the requirement names. */
  const heightOf = (width: number) => phone ? 844 : width <= 1000 ? 700 : 900;
  type Case = { name: string; alarm: typeof alarms[number]; seat: "project" | "legatus" | "board" | "overview"; width: number; lang: "uk" | "en"; theme: "light" | "dark"; count?: number; incident?: boolean };
  const cases: Case[] = [];
  for (const alarm of alarms) for (const seat of ["project", "legatus", "board", "overview"] as const) for (const width of widths)
    for (const lang of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const)
      cases.push({ name: `${phone ? "phone" : "desktop"}-${seat}-${alarm}-${width}-${lang}-${theme}`, alarm, seat, width, lang, theme });
  for (const alarm of ["failed"] as const) for (const count of [1, 5])
    cases.push({ name: `${phone ? "phone" : "desktop"}-project-${alarm}-count${count}-${widths.at(-1)}-uk-light`, alarm, seat: "project", width: widths.at(-1)!, lang: "uk", theme: "light", count });
  for (const lang of ["uk", "en"] as const)
    cases.push({ name: `${phone ? "phone" : "desktop"}-legatus-incident-unfinished-${widths.at(-1)}-${lang}-light`, alarm: "unfinished", seat: "legatus", width: widths.at(-1)!, lang, theme: "light", incident: true });
  for (const { name, alarm, seat, width, lang, theme, count, incident } of cases) {
    if (only.length && !only.some((term) => name.includes(term))) continue;
    const alarmSeat = seat === "project" ? "project" : "legatus";
    const opened = await openFixture(browser, `${base}?lang=${lang}&legatus=${incident ? "incident" : "normal"}&scenario=forms&forms=2&alarm=${alarm}&alarmSeat=${alarmSeat}${count ? `&alarmCount=${count}` : ""}`,
      { width, height: heightOf(width) }, theme, lang, "reduce", phone, 1, new Date("2026-12-05T10:00:00Z"));
    const fail = (what: string) => failures.push(`${name}: ${what}`);
    try {
      const page = opened.page;
      /* A seat that responds draws no panel, so its frame waits for the surface itself. */
      const settled = alarm === "recovered";
      const seen = (surface: string, drawn: string) => page.waitForSelector(settled ? surface : drawn, { timeout: 20_000 });
      if (phone) {
        await page.waitForSelector("[data-mobile2-bar]", { timeout: 20_000 });
        if (seat === "legatus") {
          await page.click('[data-mobile2-open="projects"]');
          await page.click("[data-mobile2-legatus]");
          await seen("[data-legatus-screen] [data-mobile2-seat-card]", "[data-legatus-screen] [data-seat-recovery-alarm]");
        } else if (seat === "overview") {
          await page.click('[data-mobile2-open="projects"]');
          await page.click('[data-mobile2-project="__overview__"]');
          await seen("[data-mobile2-bar]", '[data-seat-recovery-alarm][data-seat-recovery-role="legatus"]');
        } else if (seat === "board") await seen("[data-mobile2-bar]", '[data-seat-recovery-alarm][data-seat-recovery-role="legatus"]');
        else await seen("[data-mobile2-seat-card]", "[data-mobile2-seat-card] [data-seat-recovery-alarm]");
      } else {
        await page.waitForSelector("[data-attention-count]", { timeout: 20_000 });
        const toast = page.locator("[data-attention-toast-dismiss]");
        if (await toast.count()) await toast.first().click();
        if (seat === "legatus") {
          await page.click("[data-attention-count]");
          await seen("[data-legatus-screen] [data-legatus-seat]", "[data-legatus-screen] [data-legatus-seat] [data-seat-recovery-alarm]");
        } else if (seat === "overview") {
          await page.click("[data-rail-overview]");
          await seen("[data-rail-overview]", '[data-seat-recovery-alarm][data-seat-recovery-role="legatus"]');
        } else if (seat === "board") await seen("[data-rail-overview]", '[data-seat-recovery-alarm][data-seat-recovery-role="legatus"]');
        else await seen("[data-kanban-seat]", "[data-kanban-seat] [data-seat-recovery-alarm]");
      }
      await page.waitForTimeout(600);
      if (settled) {
        /* The messages carry their own state in the conversation and the composer counts them. */
        await page.screenshot({ path: path.join(out, `${name}.png`) });
        const panels = await page.evaluate(() => document.querySelectorAll('[data-seat-recovery-alarm], [data-seat-unconfirmed-review]').length);
        readings[name] = { panels };
        if (panels) fail(`${panels} panels drawn for a seat that responds`);
        if (opened.pageErrors.length) fail(`page errors ${opened.pageErrors.join("; ")}`);
        continue;
      }
      const read = () => page.evaluate(() => {
        const alarm = document.querySelector<HTMLElement>("[data-seat-recovery-alarm]")!;
        const box = alarm.getBoundingClientRect();
        const button = alarm.querySelector<HTMLElement>("[data-seat-recovery-action]");
        const buttonBox = button?.getBoundingClientRect();
        /* Each text node's own line boxes, against the alarm's frame, the viewport and the button. */
        const ranges: DOMRect[] = [];
        const walker = document.createTreeWalker(alarm, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (button?.contains(node) || !node.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          ranges.push(...range.getClientRects());
        }
        const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        /* The seat's own status word, where the surface draws one: it must not contradict the alarm. */
        const word = (alarm.closest("[data-mobile2-seat-card]") ?? alarm.closest("[data-orchestrator-panel]"))
          ?.querySelector<HTMLElement>("[data-orchestrator-badge], [data-mobile2-seat-badge], [data-mobile2-seat-state-word]");
        return {
          role: alarm.getAttribute("role"), kind: alarm.getAttribute("data-seat-recovery-alarm"), seatRole: alarm.getAttribute("data-seat-recovery-role"),
          onLegatusScreen: Boolean(alarm.closest("[data-legatus-screen]")),
          title: alarm.querySelector("[data-seat-recovery-title]")?.textContent ?? null,
          lines: [...alarm.querySelectorAll("[data-seat-recovery-line]")].map((line) => line.textContent),
          statusWord: word?.textContent?.trim() ?? null,
          action: button ? { kind: button.getAttribute("data-seat-recovery-action"), label: button.textContent?.trim() ?? "", width: Math.round(buttonBox!.width), height: Math.round(buttonBox!.height), disabled: (button as HTMLButtonElement).disabled } : null,
          viewport: { width: innerWidth, height: innerHeight },
          frame: { top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right) },
          wholeOnFirstScreen: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
          buttonWholeOnFirstScreen: !buttonBox || (buttonBox.top >= 0 && buttonBox.bottom <= innerHeight && buttonBox.left >= box.left - 0.5 && buttonBox.right <= box.right + 0.5),
          textCut: ranges.some((range) => range.left < box.left - 0.5 || range.right > box.right + 0.5 || range.top < box.top - 0.5 || range.bottom > box.bottom + 0.5),
          textUnderButton: !!buttonBox && ranges.some((range) => overlaps(range, buttonBox)),
          /* Nothing drawn over the button: what a press at its centre would hit. */
          buttonUncovered: !buttonBox || (() => {
            const hit = document.elementFromPoint(buttonBox.left + buttonBox.width / 2, buttonBox.top + buttonBox.height / 2);
            return !!hit && (hit === button || button!.contains(hit));
          })(),
          alarms: document.querySelectorAll("[data-seat-recovery-alarm]").length,
        };
      });
      const reading = await read();
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      /* The incident and the lost recovery together: both stay drawn on Legatus's screen. */
      const incidentShown = incident ? await page.evaluate(() => Boolean(document.querySelector("[data-legatus-screen] [data-legatus-incident] [data-legatus-incident-what]")?.textContent?.trim())) : null;
      if (incident && !incidentShown) fail("the incident section is missing beside the lost recovery");
      if (incident && reading.statusWord === null) fail("no status word is drawn beside the incident and the alarm");
      const subject = seat === "project" ? "orchestrator" : "legatus";
      if (reading.alarms !== 1) fail(`${reading.alarms} alarms drawn`);
      if (reading.role !== "alert") fail(`role ${reading.role}`);
      if (reading.seatRole !== subject) fail(`the alarm is ${reading.seatRole}'s, wanted ${subject}'s`);
      if ((seat === "board" || seat === "overview") && reading.onLegatusScreen) fail(`the ${seat} case is drawn on Legatus's screen, not on the board`);
      if (seat === "overview") {
        /* The Overview names itself: the rail's row is current (desktop), or the phone bar's title says so. */
        const onOverview = await page.evaluate((word) => document.querySelector("[data-rail-overview]")?.getAttribute("aria-current") === "page"
          || (document.querySelector("[data-mobile2-bar]")?.textContent ?? "").includes(word), translate(lang, "rail.overview"));
        if (!onOverview) fail("the overview case is not drawn on the Overview board");
      }
      if (!reading.wholeOnFirstScreen) fail(`the alarm is not whole on the first screen ${JSON.stringify(reading.frame)} in ${JSON.stringify(reading.viewport)}`);
      if (!reading.buttonWholeOnFirstScreen) fail("the button leaves the alarm or the screen");
      if (reading.textCut) fail("a text line is cut by the alarm's frame");
      if (reading.textUnderButton) fail("text runs under the button");
      if (!reading.buttonUncovered) fail("something is drawn over the button");
      if (reading.action?.kind !== "replace") fail(`the action is ${reading.action?.kind}, wanted replace`);
      if (reading.action && phone && reading.action.height < 44) fail(`the button is ${reading.action.height} px tall`);
      const expectedLabel = translate(lang, subject === "legatus" ? "seatAlarm.replace.legatus" : "seatAlarm.replace.orchestrator");
      if (reading.action?.label !== expectedLabel) fail(`the label is «${reading.action?.label}»`);
      /* The status word beside a lost seat says so; a working or finished word there contradicts the alarm. */
      const unresponsive = translate(lang, "orchPanel.badgeUnresponsive");
      if (reading.statusWord !== null && reading.statusWord !== unresponsive) fail(`the status word is «${reading.statusWord}» beside a silent seat`);
      if (count) {
        const want = translate(lang, "seatAlarm.queue", { count });
        if (!reading.lines.includes(want)) fail(`the count ${count} does not read «${want}»: ${JSON.stringify(reading.lines)}`);
      }
      // The click: open the existing flow and send nothing.
      await page.click("[data-seat-recovery-action]");
      await page.waitForTimeout(900);
      const after = await page.evaluate(() => {
        const visible = (element: Element | null) => {
          if (!element) return null;
          const box = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const shown = box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          const x = Math.min(innerWidth - 1, Math.max(0, box.left + box.width / 2));
          const y = Math.min(innerHeight - 1, Math.max(0, box.top + Math.min(box.height / 2, 12)));
          const hit = document.elementFromPoint(x, y);
          return { shown, top: Math.round(box.top), bottom: Math.round(box.bottom), onScreen: shown && box.top >= 0 && box.top < innerHeight && box.bottom > 0,
            uncovered: shown && !!hit && (element === hit || element.contains(hit)) };
        };
        const confirm = document.querySelector("[data-orchestrator-confirm]");
        const form = confirm?.closest("form") ?? null;
        return {
          draft: visible(form), draftOnLegatus: Boolean(form?.closest("[data-legatus-screen]")),
          /* The status word drawn with the opened draft: the panel's header, or the phone sheet's. */
          draftWord: (form?.closest('[data-testid="mobile-orchestrator-sheet"], [data-orchestrator-panel]'))
            ?.querySelector("[data-orchestrator-badge], [data-mobile2-seat-badge]")?.textContent?.trim() ?? null,
          draftSeatTitle: form?.closest("[data-orchestrator-panel], [data-testid=\"mobile-orchestrator-sheet\"], [role=\"dialog\"]")?.querySelector("strong")?.textContent ?? null,
          alarmStill: Boolean(document.querySelector("[data-seat-recovery-alarm]")),
          writes: (window as unknown as { __fixtureWrites: Array<{ method: string; path: string }> }).__fixtureWrites,
        };
      });
      await page.screenshot({ path: path.join(out, `${name}-after.png`) });
      if (!after.draft?.shown) fail("Replace did not draw the rotate draft");
      else if (!after.draft.onScreen || !after.draft.uncovered) fail(`the rotate draft is not visible on the screen ${JSON.stringify(after.draft)}`);
      if (seat !== "project" && !after.draftOnLegatus && !phone) fail("Legatus's Replace opened a draft outside Legatus's seat");
      if (after.draftWord !== null && after.draftWord !== unresponsive) fail(`the draft's status word is «${after.draftWord}» for a silent seat`);
      const writes = after.writes.filter((write) => /\/api\/orchestrator\/(rotate|seat|seat\/unconfirmed)$|\/api\/(send|spawn)/.test(write.path));
      if (writes.length) fail(`the click wrote ${JSON.stringify(writes)}`);
      readings[name] = { ...reading, ...(incident ? { incidentShown } : {}), click: { kind: "replace", ...after } };
      if (opened.pageErrors.length) fail(`page errors ${opened.pageErrors.join("; ")}`);
    } catch (error) {
      fail(error instanceof Error ? error.message.split("\n")[0]! : String(error));
      /* What the page showed when it failed, and the whole error, for the reader of the failure. */
      readings[name] = { error: error instanceof Error ? error.message.slice(0, 2_000) : String(error) };
      await opened.page.screenshot({ path: path.join(out, `${name}-error.png`) }).catch(() => undefined);
    }
    finally { await opened.context.close(); }
  }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ capturedAt: new Date().toISOString(), device: phone ? "phone" : "desktop", clock: "2026-12-05T10:00:00Z", timeZone: "UTC", readings, failures }, null, 2) + "\n");
  expect(failures).toEqual([]);
}

/** The Update dialog's verified-version and recovery states
 * (docs/design/update-newest-verified-agent-fallback.md), driven through the
 * real Viewer by both browser drivers at the widths each one owns. The dialog's
 * stream is spoken by the driver, and the agent route is answered here, so
 * nothing is updated or launched. `agent` is a conversation the driver's own
 * fixture lists, so opening it is a real navigation. */
export async function captureUpdateRecoveryFrames(browser: Browser, base: string, out: string, widths: readonly number[], agent: string) {
  fs.mkdirSync(out, { recursive: true });
  const { CHECKOUT_STEPS, MANAGED_STEPS, idleCheck, idleUpdate, pendingSteps, stoppedProcess } = await import("@/lib/selfUpdate/types");
  const OLD = "7fb7345".padEnd(40, "1"), VERIFIED = "2fda8a4".padEnd(40, "e"), TIP = "c81d03f".padEnd(40, "5");
  const at = "2026-12-07T09:00:00.000Z", nextAt = "2026-12-07T10:00:00.000Z";
  const rev = (sha: string, version: string) => ({ sha, short: sha.slice(0, 7), version, date: "2026-12-07T08:00:00.000Z" });
  const proc = (pid: number, revision: string) => ({ ...stoppedProcess(), state: "healthy" as const, pid, startedAt: "2026-12-07T07:00:00.000Z", lastHealthAt: at, lastHealthOk: true, revision, tail: [] });
  const delta = { commits: [{ short: VERIFIED.slice(0, 7), subject: "Show stalled-seat alerts and their actions on project boards" }],
    summary: { commitCount: 9, entryCount: 1, counts: [{ type: "Fixed", count: 1 }], groups: [{ type: "Fixed", items: ["The composer keeps a draft on reconnect."], more: 0 }] } };
  const compared = {
    mode: "managed", unsupportedReason: null, installed: rev(OLD, "1.9.1"), serving: { web: rev(OLD, "1.9.1"), runtimeHost: rev(OLD, "1.9.1") },
    available: rev(TIP, "1.9.3"), check: { ...idleCheck(), state: "update-available", at, nextPollAt: nextAt, relation: "behind", behind: 12 },
    update: idleUpdate(MANAGED_STEPS), busy: null, processes: { web: { ...proc(4141, OLD.slice(0, 7)), port: 8899 }, runtimeHost: proc(4242, OLD.slice(0, 7)) },
    meta: { branch: "main", remote: "https://github.com/example/delegatus", checkout: null, pollMinutes: 60, serverTime: at },
  };
  const ready = { state: "ready", target: rev(VERIFIED, "1.9.2"), newer: { revision: rev(TIP, "1.9.3"), state: "measuring" }, delta, behind: 9 };
  const nothing = (state: string, detail?: string) => ({ state, ...(detail ? { detail } : {}), delta: null, behind: 0 });
  const failure = (reason: string, rolledBack = true) => ({ ...idleUpdate(MANAGED_STEPS), state: "failed", target: VERIFIED, targetShort: VERIFIED.slice(0, 7), targetVersion: "1.9.2",
    deploymentId: "deploy_fixture", rolledBack, startedAt: "2026-12-07T08:58:00.000Z", finishedAt: "2026-12-07T08:59:30.000Z",
    steps: pendingSteps(MANAGED_STEPS).map((step, index) => ({ ...step, state: index < 3 ? "done" as const : index === 3 ? "failed" as const : "pending" as const, durationMs: index <= 3 ? 12_000 : null, tail: index === 3 ? [reason] : [] })) });
  const offered = { updateId: "deploy_fixture", live: false };
  /* The record earlier code left for a chosen revision still being measured. */
  const held = { ...failure("candidate artifact evidence is still being measured", false), target: TIP, targetShort: TIP.slice(0, 7), targetVersion: "1.9.3", retryReason: "artifact-evidence" };
  const checkoutFailure = { ...idleUpdate(CHECKOUT_STEPS), state: "failed" as const, target: VERIFIED, targetShort: VERIFIED.slice(0, 7),
    attemptId: "attempt_checkout", steps: pendingSteps(CHECKOUT_STEPS).map((step, index) => ({ ...step,
      state: index === 2 ? "failed" as const : index < 2 ? "done" as const : "pending" as const,
      tail: index === 2 ? ["checkout recovery fixture"] : [] })) };
  const states = [
    { name: "ready-newer-measuring", defining: "[data-newer='measuring']", actions: ["update"], snapshot: { ...compared, managedUpdate: ready } },
    { name: "measuring", defining: "[data-selection='measuring']", actions: [], snapshot: { ...compared, managedUpdate: nothing("measuring") } },
    { name: "none-verified", defining: "[data-selection='none']", actions: [], snapshot: { ...compared, managedUpdate: nothing("none", "typecheck failed on the newest revision") } },
    { name: "unverifiable", defining: "[data-selection='unavailable']", actions: [], snapshot: { ...compared,
      managedUpdate: { ...nothing("unavailable", "GitHub verification is unavailable: the rate limit for unauthenticated requests is exhausted"), source: "github", nextAt: "2026-12-07T10:20:00.000Z" } } },
    { name: "legacy-explicit", defining: "[data-held] ~ [data-selection='ready']", actions: ["update"], snapshot: { ...compared, managedUpdate: ready, update: held } },
    { name: "legacy-explicit-measuring", defining: "[data-held] ~ [data-selection='measuring']", actions: [], snapshot: { ...compared, managedUpdate: nothing("measuring"), update: held } },
    { name: "failed-checkout", defining: "[data-agent='offered']", actions: ["retry", "update-agent"], snapshot: { ...compared, mode: "checkout",
      available: null, check: { ...compared.check, state: "up-to-date", relation: "equal" },
      managedUpdate: undefined, update: checkoutFailure, updateAgent: { updateId: "attempt_checkout", live: false } } },
    { name: "up-to-date", defining: "[data-selection='up-to-date']", actions: [], snapshot: { ...compared, installed: rev(TIP, "1.9.3"), available: null,
      serving: { web: rev(TIP, "1.9.3"), runtimeHost: rev(TIP, "1.9.3") }, check: { ...compared.check, state: "up-to-date", relation: "equal", behind: 0 }, managedUpdate: nothing("up-to-date") } },
    { name: "failed", defining: "[data-agent='offered']", actions: ["update", "update-agent"], snapshot: { ...compared, managedUpdate: ready,
      update: failure("candidate health gate failed: GET / answered 500"), updateAgent: offered } },
    { name: "failed-other-verified", defining: "[data-selection='ready']", actions: ["update", "update-agent"], snapshot: { ...compared, managedUpdate: ready,
      update: { ...failure("candidate health gate failed: GET / answered 500"), target: TIP, targetShort: TIP.slice(0, 7), targetVersion: "1.9.3" }, updateAgent: offered } },
    { name: "failed-nothing-verified", defining: "[data-selection='measuring']", actions: ["update-agent"], snapshot: { ...compared, managedUpdate: nothing("measuring"),
      update: failure("candidate health gate failed: GET / answered 500", false), updateAgent: offered } },
    { name: "failed-agent-live", defining: "[data-agent='live']", actions: ["update-agent", "update"], snapshot: { ...compared, managedUpdate: ready,
      update: failure("candidate health gate failed: GET / answered 500"), updateAgent: { updateId: "deploy_fixture", live: true, conversationId: agent } } },
  ];
  const readings: Record<string, unknown>[] = [];
  const failures: string[] = [];
  for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const width of widths) {
    const phone = width < 640, height = phone ? 844 : 900;
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    try {
      await context.addInitScript(({ lang, theme, agent }) => {
        localStorage.setItem("llv_lang", lang);
        localStorage.setItem("llv-theme", theme);
        const streams: Record<string, ((event: { data: string }) => void)[]>[] = [];
        let Source = window.EventSource;
        Object.defineProperty(window, "EventSource", { configurable: true, get: () => Source, set: (Base: typeof EventSource) => {
          Source = class extends Base {
            constructor(url: string | URL) {
              super(url);
              if (String(url).startsWith("/api/self-update/events") && !String(url).includes("readOnly")) {
                const listeners: Record<string, ((event: { data: string }) => void)[]> = {};
                streams.push(listeners);
                Object.assign(this, { addEventListener: (type: string, listener: (event: { data: string }) => void) => { (listeners[type] ??= []).push(listener); } });
              }
            }
          } as typeof EventSource;
        } });
        const posts: string[] = [];
        let fetcher = window.fetch;
        Object.defineProperty(window, "fetch", { configurable: true, get: () => fetcher, set: (next: typeof fetch) => {
          fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
            if (!String(input).startsWith("/api/self-update/agent")) return next(input, init);
            posts.push(String(init?.body ?? ""));
            return Promise.resolve(new Response(JSON.stringify({ state: "live", conversationId: agent }), { status: 200, headers: { "content-type": "application/json" } }));
          }) as typeof fetch;
        } });
        Object.assign(window, { updateEmit: (data: unknown) => { for (const listeners of streams) for (const listener of listeners.state ?? []) listener({ data: JSON.stringify(data) }); return streams.length; }, updatePosts: () => posts });
      }, { lang, theme, agent });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(base);
      await page.evaluate((theme) => document.documentElement.setAttribute("data-theme", theme), theme);
      await page.waitForSelector(phone ? "[data-phone-card], [data-mobile2-shell], [data-mobile-shell]" : "[data-kanban-board]", { timeout: 30_000 });
      await openEventDialog(page, "llv:open-self-update");
      const dialog = page.locator("[data-self-update-dialog]");
      await dialog.waitFor();
      for (const state of states) {
        const tag = `${width}-${lang}-${theme}-${state.name}`;
        await page.evaluate((data) => (window as unknown as { updateEmit(data: unknown): number }).updateEmit(data), state.snapshot);
        const card = dialog.locator("[data-section='update']");
        await card.locator(state.defining).waitFor();
        /* The first screen: the dialog scrolled to its top. */
        await dialog.locator("[data-section='header']").evaluate((element) => { for (let node = element.parentElement; node; node = node.parentElement) node.scrollTop = 0; });
        const status = await dialog.locator("[data-status]").evaluate((element) => {
          const range = document.createRange(); range.selectNodeContents(element);
          const rects = [...range.getClientRects()];
          return { text: element.textContent ?? "", bottom: Math.max(...rects.map((rect) => rect.bottom)), right: Math.max(...rects.map((rect) => rect.right)) };
        });
        if (status.bottom > height || status.right > width) failures.push(`${tag}: the header status is off the first screen`);
        if (state.name.startsWith("legacy")) {
          const reason = await card.locator("[data-held]").evaluate((element) => {
            const range = document.createRange(); range.selectNodeContents(element);
            return Math.max(...[...range.getClientRects()].map((rect) => rect.bottom));
          });
          if (reason > height) failures.push(`${tag}: the old request's reason is off the first screen`);
        }
        if (state.name.startsWith("failed")) {
          const recovery = await card.locator("[data-agent]").evaluate((element) => {
            const range = document.createRange(); range.selectNodeContents(element);
            const rects = [...range.getClientRects()];
            return { bottom: Math.max(...rects.map((rect) => rect.bottom)), right: Math.max(...rects.map((rect) => rect.right)) };
          });
          const button = await card.locator("[data-action='update-agent']").evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return { bottom: rect.bottom, right: rect.right, left: rect.left };
          });
          if (recovery.bottom > height || recovery.right > width || button.bottom > height || button.left < 0 || button.right > width)
            failures.push(`${tag}: recovery status or action is outside the opening phone view`);
        }
        await page.screenshot({ path: path.join(out, `${tag}-first-screen.png`) });
        await card.locator(state.defining).scrollIntoViewIfNeeded();
        const measured = await card.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const cut: string[] = [];
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            /* A step's own title truncates with its full text in `title`. */
            if (!node.textContent?.trim() || node.parentElement?.closest(".truncate")) continue;
            const range = document.createRange(); range.selectNodeContents(node);
            for (const rect of range.getClientRects()) if (rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5) cut.push(node.textContent.trim());
          }
          const scroller = element.closest("[data-self-update-dialog]")!.querySelector<HTMLElement>(".overflow-y-auto")!;
          return {
            text: (element as HTMLElement).innerText,
            cut,
            overflow: [element.scrollWidth - element.clientWidth, scroller.scrollWidth - scroller.clientWidth, document.documentElement.scrollWidth - window.innerWidth],
            buttons: [...element.querySelectorAll<HTMLButtonElement>("button[data-action]")].filter((button) => button.dataset.action !== "toggle-log").map((button) => {
              const rect = button.getBoundingClientRect();
              return { action: button.dataset.action!, label: button.textContent ?? "", disabled: button.disabled, height: Math.round(rect.height),
                inside: rect.left >= bounds.left && rect.right <= bounds.right, clipped: button.scrollWidth > button.clientWidth + 1 };
            }),
            untranslated: /selfUpdate\.[A-Za-z]/.test(element.textContent ?? ""),
          };
        });
        if (measured.cut.length) failures.push(`${tag}: text leaves the card: ${measured.cut.join(" | ")}`);
        if (measured.overflow.some((value) => value > 1)) failures.push(`${tag}: horizontal overflow ${measured.overflow.join("/")}`);
        if (measured.untranslated) failures.push(`${tag}: an untranslated key is drawn`);
        if (measured.buttons.map((button) => button.action).join(",") !== state.actions.join(",")) failures.push(`${tag}: actions are ${measured.buttons.map((button) => button.action).join(",") || "none"}`);
        for (const button of measured.buttons) {
          if (!button.inside || button.clipped || button.disabled) failures.push(`${tag}: ${button.action} is clipped, outside or disabled`);
          if (phone && button.height < 44) failures.push(`${tag}: ${button.action} is ${button.height}px tall on a phone`);
        }
        await card.screenshot({ path: path.join(out, `${tag}.png`) });
        readings.push({ lang, theme, width, state: state.name, status: status.text, card: measured.text, buttons: measured.buttons });
      }
      /* «Open the agent» posts the failed update, leaves the dialog and opens that conversation. */
      await dialog.locator("[data-action='update-agent']").click();
      await dialog.waitFor({ state: "detached" });
      await page.waitForFunction((id) => location.hash.includes(id), agent, { timeout: 10_000 }).catch(() => failures.push(`${width}-${lang}-${theme}: the agent's conversation was not opened`));
      await page.screenshot({ path: path.join(out, `${width}-${lang}-${theme}-agent-opened.png`) });
      const posts = await page.evaluate(() => (window as unknown as { updatePosts(): string[] }).updatePosts());
      if (posts.length !== 1 || posts[0] !== JSON.stringify({ updateId: "deploy_fixture" })) failures.push(`${width}-${lang}-${theme}: agent posts were ${JSON.stringify(posts)}`);
      if (pageErrors.length) failures.push(`${width}-${lang}-${theme}: page errors ${pageErrors.join("; ")}`);
    } finally { await context.close(); }
  }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  return { frames: readings.length, failures };
}

/**
 * The shell's two notices drawn together: a `#task=` link to a task the board
 * summary left out, while a release switch offers its reload. The task read is
 * the driver's own: refused, then held, then answered with no task, so the
 * link notice is read failed, loading and gone, each time beside the release
 * notice. Neither may sit under the other or leave the screen, their text is
 * one size, they share one border, and a finger gets 44 px targets. The phone
 * runs the phone fixture over its Overview; the desktop runs the board's.
 *
 * A phone draws its column tabs right under the top bar, so there the notices
 * stand in the page above that bar. Each phone reading hit-tests every column
 * tab and taps one, first with the link notice alone, before the release
 * switch is announced, and then beside the release notice.
 */
export async function captureShellNoticeFrames(browser: Browser, out: string, phone: boolean) {
  fs.mkdirSync(out, { recursive: true });
  let mode: "refuse" | "hold" | "gone" = "refuse";
  let release = () => {};
  const server = await serveEvidenceFixture(out, phone ? "src/components/mobile/issue1671Evidence.fixture.tsx" : undefined, {
    "/api/files": () => Response.json({ files: [], tasks: [], pipelines: [], flows: [], workflows: [],
      projectCatalog: [{ project: "atlas", displayName: "Atlas", conversations: 0, smt: 1 }],
      boardWindow: { retainedAt: "2026-11-01T00:00:00.000Z", textClip: 600, omitted: { atlas: { tasks: 1 } } } }),
    "/api/tasks": async (request: Request) => {
      if (!new URL(request.url).searchParams.has("id")) return Response.json({ tasks: [], nextCursor: null });
      if (mode === "refuse") return new Response(null, { status: 503 });
      if (mode === "hold") await new Promise<void>((resolve) => { release = resolve; });
      return Response.json({ tasks: [] });
    },
  });
  const url = `${server.base}?scenario=${phone ? "cold-summary&overview=1" : "board-timeline"}&self-update-reload=1#task=older`;
  type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  const read = (page: Page) => page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const size = (element: Element | null) => (element ? getComputedStyle(element).fontSize : null);
    const border = (element: Element | null) => {
      if (!element) return null;
      const style = getComputedStyle(element);
      return `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`;
    };
    const link = document.querySelector("[data-task-link-notice]");
    const reload = document.querySelector("[data-release-reload]");
    const message = link?.querySelector("[data-task-read] .msg, p[data-task-read], [data-phone-task-gone]") ?? null;
    const retry = link?.querySelector("[data-task-read] button") ?? null;
    const close = link?.querySelector("[data-task-link-close]") ?? null;
    const reloadButton = reload?.querySelector("button") ?? null;
    /* A tab is reached when the point at the middle of the tab, and at the
       middle of each of its texts, lands on the tab itself. */
    const tabs = [...document.querySelectorAll("[data-phone-kanban-tab]")].map((tab) => {
      const parts = [...tab.querySelectorAll("[data-phone-tab-label], [data-phone-tab-count]")];
      const reached = [tab, ...parts].every((part) => {
        const rect = part.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return rect.width > 0 && rect.height > 0 && Boolean(hit && tab.contains(hit));
      });
      return { status: tab.getAttribute("data-phone-kanban-tab"), selected: tab.getAttribute("aria-selected") === "true", box: box(tab)!, parts: parts.length, reached };
    });
    return {
      column: box(document.querySelector("[data-shell-notices]")), bar: box(document.querySelector("[data-mobile2-bar]")),
      page: box(document.querySelector("[data-mobile2-screen]")), tabs,
      screen: { width: innerWidth, height: innerHeight },
      state: link?.querySelector("[data-task-read]")?.getAttribute("data-task-read") ?? (link?.querySelector("[data-phone-task-gone]") ? "gone" : null),
      text: (link as HTMLElement | null)?.innerText.replace(/\n/g, " | ") ?? null,
      link: box(link), reload: box(reload), message: box(message), retry: box(retry), close: box(close), reloadButton: box(reloadButton),
      sizes: { message: size(message), retry: size(retry), close: size(close), reload: size(reload?.querySelector("span") ?? null), reloadButton: size(reloadButton) },
      borders: { link: border(link), reload: border(reload), close: border(close) },
    };
  });
  const readings: unknown[] = [];
  const alone: unknown[] = [];
  const failures: string[] = [];
  try {
    for (const width of phone ? [390, 320] : [1440, 1000, 700]) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      mode = "refuse";
      const { context, page, pageErrors } = await openFixture(browser, url, { width, height: phone ? 844 : 900 }, theme, lang, "reduce", phone);
      /* The phone's column tabs under the notices: all of them on the screen
         below the notice column, none under a notice, each answering at its
         own middle and texts, and one tapped there and back. */
      const checkTabs = async (tag: string, reading: Awaited<ReturnType<typeof read>>) => {
        const { column, bar, page: screenBox, tabs, screen: view } = reading;
        if (!column || !bar || !screenBox) {
          failures.push(`${tag}: the notice column, the top bar or the screen is missing`);
          return;
        }
        if (column.bottom > bar.top + 0.5) failures.push(`${tag}: the notice column ends at ${column.bottom}, over the top bar at ${bar.top}`);
        if (screenBox.bottom > view.height + 0.5) failures.push(`${tag}: the screen ends at ${screenBox.bottom}, past the ${view.height} px viewport`);
        if (tabs.filter((tab) => tab.status !== "timeline").length !== 4) failures.push(`${tag}: ${tabs.length} column tabs are drawn`);
        const over = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        for (const tab of tabs) {
          if (tab.box.top < column.bottom - 0.5) failures.push(`${tag}: the ${tab.status} tab starts at ${tab.box.top}, above the notice column's end at ${column.bottom}`);
          if (tab.box.left < 0 || tab.box.right > view.width + 0.5 || tab.box.bottom > view.height) failures.push(`${tag}: the ${tab.status} tab leaves the screen`);
          if (tab.box.height < 44) failures.push(`${tag}: the ${tab.status} tab is ${tab.box.height} px tall`);
          if (!tab.parts || !tab.reached) failures.push(`${tag}: the ${tab.status} tab is covered`);
          for (const [name, part] of Object.entries({ link: reading.link, reload: reading.reload })) {
            if (part && over(part, tab.box)) failures.push(`${tag}: the ${name} notice is drawn over the ${tab.status} tab`);
          }
        }
        const from = tabs.find((tab) => tab.selected && tab.status !== "timeline");
        const to = tabs.find((tab) => !tab.selected && tab.status !== "timeline");
        if (!from || !to) {
          failures.push(`${tag}: no column tab is selected`);
          return;
        }
        for (const status of [to.status, from.status]) {
          await page.locator(`[data-phone-kanban-tab="${status}"]`).tap({ timeout: 5_000 });
          await page.locator(`[data-phone-kanban-tab="${status}"][aria-selected="true"]`).waitFor({ timeout: 5_000 });
        }
      };
      const check = async (state: "failed" | "loading" | "gone") => {
        const tag = `${width}-${lang}-${theme}-${state}`;
        const reading = await read(page);
        readings.push({ tag, ...reading });
        await page.screenshot({ path: path.join(out, `${tag}.png`) });
        if (phone) await checkTabs(tag, reading);
        const { link, reload, message, close, retry, reloadButton, screen: view } = reading;
        if (reading.state !== state) failures.push(`${tag}: the link notice reads ${reading.state}`);
        if (!link || !reload || !message || !close || !reloadButton) {
          failures.push(`${tag}: a notice or one of its parts is missing`);
          return;
        }
        /* Stacked under the top bar: the reload notice first, the link notice clear of it. */
        if (link.top < reload.bottom) failures.push(`${tag}: the link notice starts at ${link.top}, above the release notice's end at ${reload.bottom}`);
        for (const [name, part] of Object.entries({ link, reload }) as [string, Box][]) {
          if (part.left < 0 || part.right > view.width || part.top < 0 || part.bottom > view.height) failures.push(`${tag}: the ${name} notice leaves the screen`);
        }
        const inside = (outer: Box, inner: Box) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
        for (const [name, part] of Object.entries({ message, close, ...(retry ? { retry } : {}) }) as [string, Box][]) {
          if (!inside(link, part)) failures.push(`${tag}: ${name} leaves the link notice`);
        }
        if (!inside(reload, reloadButton)) failures.push(`${tag}: Reload leaves the release notice`);
        if (state === "failed" && !retry) failures.push(`${tag}: the failed read offers no Retry`);
        /* One UI text size for every message and action of both notices. */
        const sizes = new Set(Object.entries(reading.sizes).filter(([name]) => name !== "retry" || retry).map(([, value]) => value));
        if (sizes.size !== 1) failures.push(`${tag}: text sizes differ: ${JSON.stringify(reading.sizes)}`);
        /* One border for both notices, and Close drawn as a bordered secondary button. */
        if (reading.borders.link !== reading.borders.reload) failures.push(`${tag}: the notices' borders differ: ${reading.borders.link} and ${reading.borders.reload}`);
        if (!reading.borders.link?.startsWith("1px solid")) failures.push(`${tag}: the link notice has border ${reading.borders.link}`);
        if (!reading.borders.close?.startsWith("1px solid")) failures.push(`${tag}: Close has border ${reading.borders.close}`);
        if (phone) {
          for (const [name, part] of Object.entries({ close, reloadButton, ...(retry ? { retry } : {}) }) as [string, Box][]) {
            if (part.height < 44 || (name !== "reloadButton" && part.width < 44)) failures.push(`${tag}: ${name} is ${part.width}x${part.height} on a phone`);
          }
        }
      };
      try {
        await page.locator('[data-task-link-notice] [data-task-read="failed"] button').waitFor({ timeout: 15_000 });
        await page.waitForFunction(() => {
          const evidence = (window as unknown as { evidence?: { presenceReplies?: number; presence?: unknown[] } }).evidence;
          return Boolean(evidence?.presenceReplies || evidence?.presence?.length);
        });
        if (phone) {
          /* The link notice by itself, before the release switch is announced. */
          const tag = `${width}-${lang}-${theme}-failed-alone`;
          const reading = await read(page);
          alone.push({ tag, ...reading });
          await page.screenshot({ path: path.join(out, `${tag}.png`) });
          if (reading.reload || !reading.link) failures.push(`${tag}: the link notice is not alone`);
          await checkTabs(tag, reading);
        }
        await page.keyboard.press("Shift");
        await page.locator("[data-release-reload]").waitFor({ timeout: 15_000 });
        await check("failed");
        mode = "hold";
        await page.locator('[data-task-link-notice] [data-task-read="failed"] button').click();
        await page.locator('[data-task-link-notice] [data-task-read="loading"]').waitFor({ timeout: 10_000 });
        await check("loading");
        mode = "gone";
        release();
        await page.locator("[data-task-link-notice] [data-phone-task-gone]").waitFor({ timeout: 10_000 });
        await check("gone");
        /* Close dismisses the link notice alone; the release notice stays with its Reload. */
        await page.locator("[data-task-link-close]").click();
        await page.locator("[data-task-link-notice]").waitFor({ state: "detached", timeout: 10_000 });
        if (!(await page.locator("[data-release-reload] button").isVisible())) failures.push(`${width}-${lang}-${theme}: Close took the release notice away`);
        if (pageErrors.length) failures.push(`${width}-${lang}-${theme}: page errors ${pageErrors.join("; ")}`);
      } catch (error) {
        failures.push(`${width}-${lang}-${theme}: ${error instanceof Error ? error.message.split("\n", 1)[0] : String(error)}`);
        await page.screenshot({ path: path.join(out, `${width}-${lang}-${theme}-stopped.png`) }).catch(() => {});
      } finally {
        release();
        await context.close();
      }
    }
  } finally { server.stop(); }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, alone, failures }, null, 2) + "\n");
  return { frames: readings.length, alone: alone.length, failures };
}

/* A project board whose summary left three finished tasks out, past the
   board's retention, for the two drivers below. The catalog names which tasks
   it omits (`set`); `swap` replaces one of them with another at the same
   count, as a task that leaves the list while another joins it. The list read
   and the read of one task's record are each answered, held or refused as the
   driver says. `carried` are the tasks the summary does carry: a phone draws
   its columns only for a project that has one.

   The task that joins finished half an hour after the retention start the
   catalog opens with, and joins because that start moved one hourly step on.
   The list route answers only tasks finished strictly before the bound it is
   asked with, as the tasks route does, so the listing that finds it must ask
   under the catalog's current bound. It finished in a group the operator had
   hidden: its record carries that hide. */
const OLDER_BOUNDS = ["2026-06-03T12:00:00.000Z", "2026-06-03T13:00:00.000Z"] as const;
const OLDER_TITLES = { kept: "Reconcile the June invoices", gone: "Archive the May exports", left: "Close the April ledger", joined: "File the July returns" } as const;
type OlderId = keyof typeof OLDER_TITLES;
function olderBoard(carried: readonly unknown[] = []) {
  const finished: Record<OlderId, string> = { joined: "2026-06-03T12:30:00.000Z", kept: "2026-06-03T00:00:00.000Z", gone: "2026-06-02T00:00:00.000Z", left: "2026-06-01T00:00:00.000Z" };
  const row = (id: OlderId) => ({ id, project: "atlas", text: `${OLDER_TITLES[id]}\nmore`, status: "done", placement: "unplaced", assignments: [],
    createdAt: "2026-05-01T00:00:00.000Z", updatedAt: finished[id], doneAt: finished[id],
    ...(id === "joined" ? { groupHidden: { at: "2026-06-02T09:00:00.000Z", by: "operator", admitted: [] } } : {}) });
  const records: Partial<Record<OlderId, string>> = { kept: "Matched against the ledger.", joined: "Filed with the July batch." };
  const state = {
    set: "set-1", ids: ["kept", "gone", "left"] as OlderId[], retainedAt: OLDER_BOUNDS[0] as string,
    list: "answer" as "answer" | "hold" | "refuse", record: "answer" as "answer" | "hold" | "refuse",
    release: () => {},
  };
  const gate = async (mode: "answer" | "hold" | "refuse") => {
    if (mode === "hold") await new Promise<void>((resolve) => { state.release = resolve; });
  };
  const responses = {
    "/api/files": () => Response.json({ files: [], tasks: carried, pipelines: [], flows: [], workflows: [], readProjection: "board-summary",
      projectCatalog: [{ project: "atlas", displayName: "Atlas", conversations: 0, smt: 1 }],
      boardWindow: { retainedAt: state.retainedAt, textClip: 600, omitted: { atlas: { tasks: state.ids.length, set: state.set } } } }),
    "/api/tasks": async (request: Request) => {
      const params = new URL(request.url).searchParams;
      const ids = params.getAll("id");
      /* A page of the list, or the check of rows it already drew. */
      if (params.has("status")) {
        if (!ids.length) {
          await gate(state.list);
          if (state.list === "refuse") return new Response(null, { status: 503 });
        }
        const before = Date.parse(params.get("doneBefore") ?? "");
        return Response.json({ tasks: state.ids.filter((id) => (!ids.length || ids.includes(id)) && Date.parse(finished[id]) < before).map(row), nextCursor: null });
      }
      /* One task's full record: `kept` and `joined` are still answered. */
      await gate(state.record);
      if (state.record === "refuse") return new Response(null, { status: 503 });
      return Response.json({ tasks: state.ids.filter((id) => ids.includes(id) && records[id]).map((id) => ({ ...row(id), details: records[id], revision: `task-v1:${id}` })) });
    },
  };
  return {
    state, responses,
    reset: () => { state.release(); Object.assign(state, { set: "set-1", ids: ["kept", "gone", "left"], retainedAt: OLDER_BOUNDS[0], list: "answer", record: "answer", release: () => {} }); },
    /** `left` leaves the omitted tasks and `joined` joins them as the retention
        start moves an hour on: the count stands. */
    swap: () => Object.assign(state, { set: "set-2", ids: ["joined", "kept", "gone"], retainedAt: OLDER_BOUNDS[1] }),
  };
}
/**
 * A conversation's link to a finished task past the board's retention, on the
 * desktop board. The summary leaves the task out, its id is one an older
 * writer minted with a space on each side, and no card of it is drawn: its
 * place is a row of the Hidden tray.
 *
 * The link is sent from the task's own project and from another one. The
 * driver refuses the first read, so the shell's notice offers Retry with the
 * tray closed and the page where it was, then answers the retry. The link
 * must land on the task: the board of its project, the Hidden tray open under
 * the control that leads to it, the task's row inside the tray and on the
 * screen with its title, and the keyboard on that row's Show, reached at the
 * button's middle. Done still holds its one card, no task was written and the
 * browser stores what it stored before. Enter on the focused Show then stands
 * the task's card in Done by one more read, again with nothing written.
 *
 * The link is the page's own event (`llv:mcp-navigate`), as a task chip in a
 * conversation sends it; nothing is pressed by position or by label.
 */
export async function captureTaskLinkLandingFrames(browser: Browser, out: string) {
  fs.mkdirSync(out, { recursive: true });
  const now = new Date("2026-06-10T12:00:00.000Z");
  const titles = { work: "Prepare the quarterly export", done: "Publish the June summary", expired: "Archive the May exports", other: "Close the April ledger", elsewhere: "Review the border config" };
  const row = (id: string, project: string, text: string, status: string, doneAt?: string) => ({ id, project, text: `${text}\nmore`, status, placement: "unplaced", assignments: [],
    revision: `task-v1:${id.trim()}`, createdAt: "2026-05-01T00:00:00.000Z", updatedAt: doneAt ?? "2026-06-09T00:00:00.000Z", ...(doneAt ? { doneAt } : {}) });
  const carried = [row("c1", "atlas", titles.work, "assigned"), row("c3", "atlas", titles.done, "done", "2026-06-10T09:00:00.000Z"), row("b1", "borealis", titles.elsewhere, "assigned")];
  const omitted = [row(" o2 ", "atlas", titles.expired, "done", "2026-06-02T00:00:00.000Z"), row("o3", "atlas", titles.other, "done", "2026-06-01T00:00:00.000Z")];
  const target = omitted[0]!;
  const state = { record: "answer" as "answer" | "refuse", requests: [] as string[], writes: [] as string[] };
  const server = await serveEvidenceFixture(out, undefined, {
    "/api/files": () => Response.json({ files: [], tasks: carried, pipelines: [], flows: [], workflows: [], readProjection: "board-summary",
      projectCatalog: [{ project: "atlas", displayName: "Atlas", conversations: 0, smt: 2 }, { project: "borealis", displayName: "Borealis", conversations: 0, smt: 1 }],
      boardWindow: { retainedAt: "2026-06-07T12:00:00.000Z", textClip: 600, omitted: { atlas: { tasks: omitted.length, set: "set-1" } } } }),
    "/api/tasks": (request: Request) => {
      if (request.method !== "GET") {
        state.writes.push(`${request.method} ${new URL(request.url).search}`);
        return new Response(null, { status: 500 });
      }
      const params = new URL(request.url).searchParams;
      const ids = params.getAll("id");
      /* A page of the tray's own list, or its check of rows it drew. */
      if (params.has("status")) return Response.json({ tasks: omitted.filter((task) => !ids.length || ids.includes(task.id)), nextCursor: null });
      state.requests.push(`byId:${ids.join("|")}`);
      if (state.record === "refuse") return new Response(null, { status: 503 });
      return Response.json({ tasks: omitted.filter((task) => ids.includes(task.id)).map((task) => ({ ...task, details: "Moved to cold storage." })) });
    },
  });
  const read = (page: Page) => page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    };
    /* The contrast of two drawn colours, as the browser resolves them. */
    const contrast = (first: string, second: string) => {
      const probe = document.createElement("canvas").getContext("2d")!;
      const luminance = (colour: string) => {
        probe.clearRect(0, 0, 1, 1);
        probe.fillStyle = colour;
        probe.fillRect(0, 0, 1, 1);
        const [red, green, blue] = [...probe.getImageData(0, 0, 1, 1).data].map((value) => {
          const share = value / 255;
          return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
      };
      const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
      return (high! + 0.05) / (low! + 0.05);
    };
    const tray = document.querySelector(".hidden-tray");
    const targetRow = tray?.querySelector("[data-tray-target]") ?? null;
    const action = targetRow?.querySelector<HTMLElement>(".show") ?? null;
    const actionBox = box(action);
    const hit = actionBox ? document.elementFromPoint((actionBox.left + actionBox.right) / 2, (actionBox.top + actionBox.bottom) / 2) : null;
    const notice = document.querySelector("[data-task-link-notice]");
    /* What the browser keeps, less the two records any visit to a project
       writes: the project on screen and the copy of its board a new document
       paints from. A pinned task, a collapsed group or a sort would show here. */
    const stored = Object.fromEntries(Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!)
      .filter((key) => key !== "llvProject" && key !== "llvBoards").sort().map((key) => [key, localStorage.getItem(key)]));
    return {
      screen: { width: innerWidth, height: innerHeight }, hash: location.hash,
      notice: notice?.querySelector("[data-task-read]")?.getAttribute("data-task-read") ?? (notice?.querySelector("[data-phone-task-gone]") ? "gone" : null),
      retry: Boolean(notice?.querySelector("[data-task-read] button")),
      tray: box(tray), trayHead: tray?.querySelector(".head")?.textContent ?? null,
      target: targetRow ? { id: targetRow.getAttribute("data-hidden-task") ?? targetRow.getAttribute("data-hidden-group"), title: targetRow.querySelector(".title")?.textContent ?? null, box: box(targetRow) } : null,
      action: action ? { text: action.textContent ?? "", box: actionBox, focused: document.activeElement === action, reached: Boolean(hit && action.contains(hit)),
        ring: `${getComputedStyle(action).outlineStyle} ${getComputedStyle(action).outlineWidth}`, ringContrast: contrast(getComputedStyle(action).outlineColor, getComputedStyle(tray!).backgroundColor) } : null,
      focus: document.activeElement ? `${document.activeElement.tagName.toLowerCase()}${document.activeElement.className ? `.${String(document.activeElement.className).split(" ")[0]}` : ""}` : null,
      doneCards: [...document.querySelectorAll<HTMLElement>('.column[data-status="done"] .card')].map((element) => element.getAttribute("data-id")),
      doneTitles: [...document.querySelectorAll<HTMLElement>('.column[data-status="done"] .card .title')].map((element) => element.textContent ?? ""),
      hidden: document.querySelector('[data-bar="project"]')?.getAttribute("data-hidden-count") ?? null,
      patches: (window as unknown as { evidence?: { taskPatches?: unknown[] } }).evidence?.taskPatches?.length ?? 0,
      stored: JSON.stringify(stored),
      pinned: Object.keys(stored).filter((key) => key.startsWith("llvTaskExpand:") && stored[key] !== "[]"),
    };
  });
  const readings: unknown[] = [];
  const failures: string[] = [];
  try {
    for (const look of [{ width: 1000, height: 700, lang: "en", theme: "dark" }, { width: 1440, height: 900, lang: "uk", theme: "light" }] as const) for (const from of ["atlas", "borealis"] as const) {
      const name = `${from}-${look.width}-${look.lang}-${look.theme}`;
      state.record = "answer";
      state.requests.length = 0;
      state.writes.length = 0;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?scenario=board-timeline#p=${from}`, { width: look.width, height: look.height }, look.theme, look.lang, "reduce", false, 1, now);
      const fail = (step: string, what: string) => failures.push(`${name}-${step}: ${what}`);
      const shot = async (step: string) => {
        const reading = await read(page);
        readings.push({ tag: `${name}-${step}`, ...reading, requests: [...state.requests], writes: [...state.writes] });
        await page.screenshot({ path: path.join(out, `${name}-${step}.png`) });
        return reading;
      };
      try {
        /* The board of the project the link is sent from, with its own card drawn. */
        await page.locator(`.card[data-id="task:${from === "atlas" ? "c1" : "b1"}"]`).waitFor({ timeout: 30_000 });
        const before = await read(page);
        if (before.tray) fail("before", "the Hidden tray is open before any link");

        state.record = "refuse";
        await page.evaluate((id) => { window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } })); }, target.id);
        await page.locator('[data-task-link-notice] [data-task-read="failed"] button').waitFor({ timeout: 15_000 });
        const refused = await shot("01-refused");
        if (refused.tray || refused.target) fail("01-refused", "the tray opened on a refused read");
        if (refused.hash !== `#p=${from}`) fail("01-refused", `the page moved to ${refused.hash}`);
        if (state.requests.join() !== `byId:${target.id}`) fail("01-refused", `the reads were ${JSON.stringify(state.requests)}`);

        state.record = "answer";
        await page.locator('[data-task-link-notice] [data-task-read="failed"] button').click();
        await page.locator(".hidden-tray [data-tray-target]").waitFor({ timeout: 10_000 });
        await page.locator("[data-task-link-notice]").waitFor({ state: "detached", timeout: 10_000 });
        const landed = await shot("02-landed");
        if (landed.hash !== "#p=atlas") fail("02-landed", `the page stands on ${landed.hash}`);
        if (landed.target?.id !== target.id || landed.target.title !== titles.expired) fail("02-landed", `the tray's target row is ${JSON.stringify(landed.target)}`);
        if (!landed.action?.focused) fail("02-landed", `the keyboard is on ${landed.focus} while the row's Show should hold it`);
        if (!landed.action?.reached) fail("02-landed", "the row's Show is covered at its middle");
        /* The press on Retry was a pointer's: the ring is drawn all the same, and reads against the tray. */
        if (landed.action?.ring !== "solid 2px") fail("02-landed", `the focused Show draws the ring ${landed.action?.ring}`);
        else if (landed.action.ringContrast < 3) fail("02-landed", `the ring reads ${landed.action.ringContrast.toFixed(2)}:1 against the tray`);
        const { tray, screen } = landed;
        const rowBox = landed.target?.box;
        if (!tray || !rowBox || rowBox.top < tray.top - 0.5 || rowBox.bottom > tray.bottom + 0.5 || rowBox.left < tray.left - 0.5 || rowBox.right > tray.right + 0.5) fail("02-landed", "the target row is outside the tray");
        if (!tray || tray.left < 0 || tray.top < 0 || tray.right > screen.width + 0.5 || tray.bottom > screen.height + 0.5) fail("02-landed", "the tray leaves the screen");
        if (landed.doneCards.join() !== "task:c3") fail("02-landed", `Done holds ${landed.doneCards.join() || "nothing"}`);
        if (landed.hidden !== String(omitted.length)) fail("02-landed", `the bar counts ${landed.hidden} hidden`);
        if (state.requests.join() !== `byId:${target.id},byId:${target.id}`) fail("02-landed", `the reads were ${JSON.stringify(state.requests)}`);
        if (state.writes.length || landed.patches !== before.patches) fail("02-landed", `a task was written: ${JSON.stringify(state.writes)}, ${landed.patches - before.patches} patches`);
        if (landed.stored !== before.stored) fail("02-landed", `the browser's stored values changed: ${landed.stored} from ${before.stored}`);
        if (landed.pinned.length) fail("02-landed", `the link pinned ${landed.pinned.join()}`);

        /* The focused action is the row's own Show: Enter stands the card in Done, by a read. */
        await page.keyboard.press("Enter");
        await page.locator(`.column[data-status="done"] .card[data-id="task:${target.id}"]`).waitFor({ timeout: 10_000 });
        const shown = await shot("03-shown");
        if ([...shown.doneCards].sort().join() !== [`task:${target.id}`, "task:c3"].sort().join()) fail("03-shown", `Done holds ${shown.doneCards.join()}`);
        if (!shown.doneTitles.includes(titles.expired)) fail("03-shown", `Done reads ${shown.doneTitles.join(" | ")}`);
        if (shown.tray) fail("03-shown", "the tray stayed open after Show");
        if (state.writes.length || shown.patches !== before.patches) fail("03-shown", `Show wrote a task: ${JSON.stringify(state.writes)}, ${shown.patches - before.patches} patches`);
        if (pageErrors.length) fail("page", pageErrors.join("; "));
      } catch (error) {
        fail("stopped", error instanceof Error ? error.message.split("\n", 1)[0]! : String(error));
        await shot("stopped").catch(() => {});
      } finally {
        await context.close();
      }
    }
  } finally { server.stop(); }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  return { frames: readings.length, failures };
}

/** Ask the page for the catalog now instead of at its next poll. */
const refreshCatalog = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event("llv:files-changed")); });

/**
 * The Hidden tray's «Finished earlier» section over a project board whose
 * summary left three finished tasks out, past the board's retention.
 *
 * The count line, the loading line and the failure line say something and are
 * no row to act on: each is read under the pointer and must keep its
 * background, while a task row beside it takes the hover fill.
 *
 * With the tray open, one omitted task leaves and another joins at the same
 * count. The section lists again from its first page: the driver holds that
 * read, refuses it, then answers the retry, and the task that joined stands in
 * the server's order with as many rows as the header counts.
 *
 * Show reads the task's full record and draws its card in Done. The driver
 * refuses the first read, answers the retry, and answers the second task with
 * nothing, so each step is read with its receipt: no card and no success line
 * before a record stands, Retry beside a refused read, none beside a task that
 * is gone.
 *
 * The task that joined finished in a group the operator had hidden. One Show
 * on its row stands its own card in Done beside the first, and the success
 * line follows that card.
 *
 * This tray holds only older tasks, so it opens with no row drawn. Opened
 * from ⋯ with the keyboard, at 1440 and 1000 px, focus must land on the first
 * Show once the list answers, on Retry when it is refused, and return to ⋯
 * on Escape.
 */
export async function captureOlderTrayFrames(browser: Browser, out: string) {
  fs.mkdirSync(out, { recursive: true });
  const titles = OLDER_TITLES;
  const board = olderBoard();
  const server = await serveEvidenceFixture(out, undefined, board.responses);
  const read = (page: Page) => page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    };
    const card = (id: string) => [...document.querySelectorAll<HTMLElement>(".card")].find((element) => element.getAttribute("data-id") === `task:${id}`) ?? null;
    const kept = card("kept");
    return {
      screen: { width: innerWidth, height: innerHeight },
      tray: Boolean(document.querySelector(".hidden-tray")),
      rows: [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task")),
      head: document.querySelector(".hidden-tray .head .n")?.textContent ?? null,
      counted: document.querySelector("[data-older-count]")?.getAttribute("data-older-count") ?? null,
      more: document.querySelector("[data-older-more]")?.getAttribute("data-older-more") ?? null,
      failed: Boolean(document.querySelector("[data-older-failed]")),
      kept: box(kept), column: kept?.closest<HTMLElement>(".column")?.dataset.status ?? null, title: kept?.querySelector(".title")?.textContent ?? null,
      gone: Boolean(card("gone")),
      joined: box(card("joined")), joinedColumn: card("joined")?.closest<HTMLElement>(".column")?.dataset.status ?? null,
      doneCards: [...document.querySelectorAll<HTMLElement>('.column[data-status="done"] .card')].map((element) => element.getAttribute("data-id")),
      hiddenGroups: [...document.querySelectorAll("[data-hidden-group]")].map((group) => group.getAttribute("data-hidden-group")),
      receipts: [...document.querySelectorAll("[data-kanban-receipt]")].map((receipt) => ({
        text: receipt.querySelector(".msg")?.textContent ?? "", action: receipt.querySelector(".act")?.textContent ?? null, box: box(receipt),
      })),
    };
  });
  const readings: unknown[] = [];
  const failures: string[] = [];
  try {
    for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      board.reset();
      const name = `${lang}-${theme}`;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?scenario=board-timeline`, { width: 1440, height: 900 }, theme, lang, "reduce");
      const shot = async (step: string, extra: Record<string, unknown> = {}) => {
        const reading = await read(page);
        readings.push({ tag: `${name}-${step}`, ...reading, ...extra });
        await page.screenshot({ path: path.join(out, `${name}-${step}.png`) });
        return reading;
      };
      const fail = (step: string, what: string) => failures.push(`${name}-${step}: ${what}`);
      const openTray = async () => {
        await page.locator("[data-bar-more]").click();
        await page.locator("[data-bar-more-hidden]").click();
        await page.locator(".hidden-tray [data-older-task]").first().waitFor({ timeout: 10_000 });
      };
      /* The background a tray line draws with the pointer away, and with the
         pointer over its text (never over a button it holds). */
      const background = (selector: string) => page.locator(selector).evaluate((element) => getComputedStyle(element).backgroundColor);
      const hovered = async (selector: string) => {
        await page.mouse.move(2, 2);
        const rest = await background(selector);
        await page.locator(`${selector} .t`).hover({ timeout: 5_000 });
        return { rest, over: await background(selector) };
      };
      const receiptOf = (reading: Awaited<ReturnType<typeof read>>, title: string) => reading.receipts.filter((receipt) => receipt.text.includes(title));
      try {
        /* The catalog that names the project also carries the count the Hidden row is drawn from. */
        await page.locator('[data-rail-row="atlas"]').waitFor({ timeout: 15_000 });
        await olderTrayByKeyboard(page, board, shot, fail);
        await openTray();
        const listed = await shot("tray");
        if (listed.rows.join() !== "kept,gone,left") fail("tray", `the section lists ${listed.rows.join()}`);
        if (listed.kept || listed.receipts.length) fail("tray", "a card or a receipt is drawn before anything was asked");

        /* The count line under the pointer keeps its background; a task row takes the fill. */
        const taskRow = await hovered('.hidden-tray [data-older-task="gone"]');
        const summary = await hovered(".hidden-tray [data-older-summary]");
        await shot("hover", { summary, taskRow });
        if (summary.over !== summary.rest) fail("hover", `the count line turns ${summary.over} from ${summary.rest} under the pointer`);
        if (taskRow.over === taskRow.rest) fail("hover", `a task row keeps ${taskRow.rest} under the pointer`);

        /* One task leaves and another joins at the same count, with the tray open:
           the rows that stay are confirmed, and the list is read again, held here. */
        board.swap();
        board.state.list = "hold";
        await refreshCatalog(page);
        await page.locator('.hidden-tray [data-older-more="loading"]').waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task")).join() === "kept,gone", undefined, { timeout: 10_000 });
        const loadingLine = await hovered(".hidden-tray [data-older-more]");
        const loading = await shot("loading", { loadingLine });
        if (loading.rows.join() !== "kept,gone") fail("loading", `the section lists ${loading.rows.join()} while the list is read again`);
        if (loadingLine.over !== loadingLine.rest) fail("loading", `the loading line turns ${loadingLine.over} from ${loadingLine.rest} under the pointer`);

        /* That read refused: the rows that stand stay, with Retry on a line that takes no fill. */
        board.state.list = "refuse";
        board.state.release();
        await page.locator(".hidden-tray [data-older-failed]").waitFor({ timeout: 10_000 });
        const failedLine = await hovered(".hidden-tray [data-older-failed]");
        const refusedList = await shot("failed", { failedLine });
        if (refusedList.rows.join() !== "kept,gone") fail("failed", `the section lists ${refusedList.rows.join()} beside the refused read`);
        if (failedLine.over !== failedLine.rest) fail("failed", `the failure line turns ${failedLine.over} from ${failedLine.rest} under the pointer`);

        /* Retry lists the task that joined, in the server's order, and the section ends at its count. */
        board.state.list = "answer";
        await page.locator(".hidden-tray [data-older-failed] .show").click();
        await page.locator('.hidden-tray [data-older-task="joined"]').waitFor({ timeout: 10_000 });
        await page.locator(".hidden-tray [data-older-more]").waitFor({ state: "detached", timeout: 10_000 });
        const joined = await shot("joined");
        if (joined.rows.join() !== "joined,kept,gone") fail("joined", `the section lists ${joined.rows.join()}`);
        if (joined.counted !== String(joined.rows.length) || !joined.head?.includes(String(joined.rows.length))) fail("joined", `${joined.rows.length} rows stand under a count of ${joined.counted} and the header ${joined.head}`);
        if (joined.failed || joined.more !== null) fail("joined", "the section still shows a loading or a failure line");

        /* A refused read: the tray closes, nothing is claimed, and Retry is offered. */
        board.state.record = "refuse";
        await page.locator('[data-older-task="kept"] .show').click();
        await page.locator("[data-kanban-receipt] .act").waitFor({ timeout: 10_000 });
        const refused = await shot("refused");
        const refusal = receiptOf(refused, titles.kept);
        if (refused.tray) fail("refused", "the tray stayed open");
        if (refused.kept) fail("refused", "a card is drawn for a record that was not read");
        if (refusal.length !== 1 || !refusal[0]!.action) fail("refused", `the receipts read ${JSON.stringify(refused.receipts)}`);

        /* Retry reads the record: the card stands in Done, on the screen, and only then the board says so. */
        board.state.record = "answer";
        await page.locator("[data-kanban-receipt] .act").click();
        await page.locator('.card[data-id="task:kept"]').waitFor({ timeout: 10_000 });
        await page.waitForFunction((title) => [...document.querySelectorAll("[data-kanban-receipt]")].some((receipt) => !receipt.querySelector(".act") && (receipt.querySelector(".msg")?.textContent ?? "").includes(title)), titles.kept, { timeout: 10_000 });
        const opened = await shot("opened");
        const success = receiptOf(opened, titles.kept).filter((receipt) => !receipt.action);
        if (opened.column !== "done") fail("opened", `the card stands in ${opened.column}`);
        if (opened.title !== titles.kept) fail("opened", `the card reads ${opened.title}`);
        if (!opened.kept || opened.kept.left < 0 || opened.kept.top < 0 || opened.kept.right > opened.screen.width || opened.kept.bottom > opened.screen.height) fail("opened", "the card is off the screen");
        if (success.length !== 1 || success[0]!.text === refusal[0]?.text) fail("opened", `the receipts read ${JSON.stringify(opened.receipts)}`);
        for (const receipt of opened.receipts) {
          if (receipt.box && (receipt.box.left < 0 || receipt.box.right > opened.screen.width || receipt.box.bottom > opened.screen.height)) fail("opened", "a receipt leaves the screen");
        }

        /* A task the server no longer answers: said so, with no Retry and no card. */
        await openTray();
        const again = await read(page);
        if (again.rows.join() !== "joined,gone") fail("gone", `the section lists ${again.rows.join()} beside the opened card`);
        await page.locator('[data-older-task="gone"] .show').click();
        await page.waitForFunction((title) => [...document.querySelectorAll("[data-kanban-receipt] .msg")].some((message) => (message.textContent ?? "").includes(title)), titles.gone, { timeout: 10_000 });
        const gone = await shot("gone");
        const absent = receiptOf(gone, titles.gone);
        if (gone.gone) fail("gone", "a card is drawn for a task that is gone");
        if (absent.length !== 1 || absent[0]!.action) fail("gone", `the receipts read ${JSON.stringify(gone.receipts)}`);
        if (gone.column !== "done") fail("gone", "the opened card left its column");

        /* The task that finished in a hidden group: one Show stands its own card in Done, counted once, and only then the board says so. */
        await openTray();
        const listedGroup = await read(page);
        if (listedGroup.rows.join() !== "joined,gone" || listedGroup.hiddenGroups.length) fail("group", `the tray lists ${listedGroup.rows.join()} and the hidden groups ${listedGroup.hiddenGroups.join()}`);
        await page.locator('[data-older-task="joined"] .show').click();
        await page.locator('.card[data-id="task:joined"]').waitFor({ timeout: 10_000 });
        await page.waitForFunction((title) => [...document.querySelectorAll("[data-kanban-receipt]")].some((receipt) => !receipt.querySelector(".act") && (receipt.querySelector(".msg")?.textContent ?? "").includes(title)), titles.joined, { timeout: 10_000 });
        const group = await shot("group");
        const shownGroup = receiptOf(group, titles.joined).filter((receipt) => !receipt.action);
        if (group.joinedColumn !== "done") fail("group", `the card stands in ${group.joinedColumn}`);
        if ([...group.doneCards].sort().join() !== "task:joined,task:kept") fail("group", `Done holds ${group.doneCards.join()}`);
        if (!group.joined || group.joined.left < 0 || group.joined.top < 0 || group.joined.right > group.screen.width || group.joined.bottom > group.screen.height) fail("group", "the card is off the screen");
        if (shownGroup.length !== 1) fail("group", `the receipts read ${JSON.stringify(group.receipts)}`);
        if (group.tray) fail("group", "the tray stayed open");
        if (pageErrors.length) fail("page", `page errors ${pageErrors.join("; ")}`);
      } catch (error) {
        fail("stopped", error instanceof Error ? error.message.split("\n", 1)[0]! : String(error));
        await page.screenshot({ path: path.join(out, `${name}-stopped.png`) }).catch(() => {});
      } finally {
        board.state.release();
        await context.close();
      }
    }
    /* The same keyboard open where the bar folds its controls into ⋯. */
    for (const [lang, theme] of [["en", "dark"], ["uk", "light"]] as const) {
      board.reset();
      const name = `${lang}-${theme}-1000`;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?scenario=board-timeline`, { width: 1000, height: 700 }, theme, lang, "reduce");
      const shot = async (step: string, extra: Record<string, unknown> = {}) => {
        const reading = await read(page);
        readings.push({ tag: `${name}-${step}`, ...reading, ...extra });
        await page.screenshot({ path: path.join(out, `${name}-${step}.png`) });
        return reading;
      };
      const fail = (step: string, what: string) => failures.push(`${name}-${step}: ${what}`);
      try {
        await page.locator('[data-rail-row="atlas"]').waitFor({ timeout: 15_000 });
        await olderTrayByKeyboard(page, board, shot, fail);
        if (pageErrors.length) fail("page", `page errors ${pageErrors.join("; ")}`);
      } catch (error) {
        fail("stopped", error instanceof Error ? error.message.split("\n", 1)[0]! : String(error));
        await page.screenshot({ path: path.join(out, `${name}-stopped.png`) }).catch(() => {});
      } finally {
        board.state.release();
        await context.close();
      }
    }
  } finally { server.stop(); }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  return { frames: readings.length, failures };
}

/** The Hidden tray opened from ⋯ with the keyboard alone, twice: with its
    list answered and with it refused. Where focus rests is read each time,
    and after Escape. Leaves the tray closed and the list answering. */
async function olderTrayByKeyboard(
  page: Page,
  board: ReturnType<typeof olderBoard>,
  shot: (step: string, extra?: Record<string, unknown>) => Promise<unknown>,
  fail: (step: string, what: string) => void,
) {
  const focus = () => page.evaluate(() => {
    const active = document.activeElement;
    const tray = document.querySelector(".hidden-tray");
    const row = active?.closest("[data-older-task]");
    return {
      on: !active || active === document.body ? "page"
        : row && active.matches("button") ? `show:${row.getAttribute("data-older-task")}`
        : active.closest("[data-older-failed]") && active.matches("button") ? "retry"
        : active === tray ? "tray"
        : active.hasAttribute("data-bar-more") ? "more" : active.tagName.toLowerCase(),
      ring: active ? getComputedStyle(active).outlineStyle !== "none" : false,
    };
  });
  const open = async (settled: string) => {
    await page.locator("[data-bar-more]").focus();
    await page.keyboard.press("Enter");
    await page.locator("[data-bar-more-hidden]").focus();
    await page.keyboard.press("Enter");
    await page.locator(settled).first().waitFor({ timeout: 10_000 });
  };
  const escape = async (step: string) => {
    await page.keyboard.press("Escape");
    await page.locator(".hidden-tray").waitFor({ state: "detached", timeout: 5_000 });
    const after = await focus();
    if (after.on !== "more") fail(step, `Escape leaves focus on ${after.on}`);
  };
  /* The list answers: the first Show holds focus with no Tab pressed, and Enter is not needed to get there. */
  await open(".hidden-tray [data-older-task]");
  const answered = await focus();
  await shot("keys", { focus: answered });
  if (answered.on !== "show:kept") fail("keys", `after a keyboard open focus rests on ${answered.on}`);
  if (!answered.ring) fail("keys", "the focused Show draws no focus ring");
  await escape("keys");
  /* The list is refused: Retry holds focus. */
  board.state.list = "refuse";
  await open(".hidden-tray [data-older-failed]");
  const refused = await focus();
  await shot("keys-refused", { focus: refused });
  if (refused.on !== "retry") fail("keys-refused", `beside a refused list focus rests on ${refused.on}`);
  await escape("keys-refused");
  board.state.list = "answer";
}

/**
 * The phone's Hidden tasks sheet, section «Finished earlier», over the same
 * board at 390 and 320 px.
 *
 * With the sheet open, one omitted task leaves and another joins at the same
 * count: the section lists again without being reopened, and stands with as
 * many rows as the sheet counts.
 *
 * Show on an older row is a read of the task's record, as on the desktop
 * tray. The driver holds that read, refuses it, then answers the retry: no
 * receipt and no card while it is held, Retry beside the refusal, and the
 * success line only together with the card in Done, on the screen, and a Done
 * count one higher. A second task the server no longer answers is said to be
 * gone, with no Retry and no card.
 *
 * The task that joined finished in a group the operator had hidden. One Show
 * on its row stands its own card in Done, the count one higher again, and the
 * success line follows that card.
 */
export async function captureOlderSheetFrames(browser: Browser, out: string) {
  fs.mkdirSync(out, { recursive: true });
  const titles = OLDER_TITLES;
  const board = olderBoard([{ id: "current", project: "atlas", text: "Prepare the August close", status: "assigned", placement: "unplaced", assignments: [],
    revision: "task-v1:current", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z" }]);
  const server = await serveEvidenceFixture(out, "src/components/mobile/issue1671Evidence.fixture.tsx", board.responses);
  const read = (page: Page) => page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    };
    const card = (id: string) => [...document.querySelectorAll<HTMLElement>("[data-phone-card]")].find((element) => element.getAttribute("data-phone-card") === `task:${id}`) ?? null;
    const kept = card("kept");
    const receipt = document.querySelector<HTMLElement>("[data-mobile2-receipt]");
    return {
      screen: { width: innerWidth, height: innerHeight },
      sheet: document.querySelector("[data-mobile2-sheet='hidden']") ? (document.querySelector<HTMLElement>("[data-mobile2-sheet='hidden']")!.innerText.split("\n", 1)[0] ?? "") : null,
      rows: [...document.querySelectorAll("[data-phone-older-row]")].map((row) => row.getAttribute("data-phone-older-row")),
      counted: document.querySelector("[data-phone-older]")?.getAttribute("data-phone-older") ?? null,
      more: document.querySelector("[data-phone-older-more]")?.getAttribute("data-phone-older-more") ?? null,
      failed: Boolean(document.querySelector("[data-phone-older-failed]")),
      kept: box(kept), column: kept?.closest<HTMLElement>("[data-phone-kanban-column]")?.getAttribute("data-phone-kanban-column") ?? null,
      gone: Boolean(card("gone")),
      joined: box(card("joined")), joinedColumn: card("joined")?.closest<HTMLElement>("[data-phone-kanban-column]")?.getAttribute("data-phone-kanban-column") ?? null,
      hiddenGroups: [...document.querySelectorAll("[data-phone-hidden-row]")].map((group) => group.getAttribute("data-phone-hidden-row")),
      active: document.querySelector("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active") ?? null,
      done: document.querySelector('[data-phone-kanban-tab="done"] [data-phone-tab-count]')?.getAttribute("data-phone-tab-count") ?? null,
      receipt: receipt ? { text: receipt.querySelector("span")?.textContent ?? "", error: receipt.hasAttribute("data-mobile2-receipt-error"),
        action: receipt.querySelector("[data-mobile2-receipt-undo]")?.textContent ?? null, box: box(receipt) } : null,
    };
  });
  const readings: unknown[] = [];
  const failures: string[] = [];
  try {
    for (const width of [390, 320]) for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
      board.reset();
      const name = `${width}-${lang}-${theme}`;
      const { context, page, pageErrors } = await openFixture(browser, `${server.base}?scenario=cold-summary#p=atlas`, { width, height: 844 }, theme, lang, "reduce", true);
      const shot = async (step: string) => {
        const reading = await read(page);
        readings.push({ tag: `${name}-${step}`, ...reading });
        await page.screenshot({ path: path.join(out, `${name}-${step}.png`) });
        return reading;
      };
      const fail = (step: string, what: string) => failures.push(`${name}-${step}: ${what}`);
      const openSheet = async () => {
        await page.locator('[data-mobile2-open="menu"]').click();
        await page.locator('[data-mobile2-open="hidden"]').click();
        await page.locator("[data-phone-hidden-sheet] [data-phone-older-row]").first().waitFor({ timeout: 10_000 });
      };
      const show = (id: OlderId) => page.locator(`[data-phone-older-row="${id}"] [data-phone-older-show]`).click();
      try {
        await page.locator('[data-phone-kanban-tab="done"]').waitFor({ timeout: 15_000 });
        /* The Hidden row of the menu is drawn from the count the catalog carries. */
        await page.waitForFunction(() => performance.getEntriesByType("resource").some((entry) => entry.name.includes("/api/files")), undefined, { timeout: 15_000 });
        await openSheet();
        const listed = await shot("sheet");
        const before = listed.done;
        if (listed.rows.join() !== "kept,gone,left") fail("sheet", `the section lists ${listed.rows.join()}`);
        if (listed.kept || listed.receipt) fail("sheet", "a card or a receipt is drawn before anything was asked");

        /* One task leaves and another joins at the same count, with the sheet open. */
        board.swap();
        await refreshCatalog(page);
        await page.locator('[data-phone-older-row="joined"]').waitFor({ timeout: 10_000 });
        await page.locator("[data-phone-older-more]").waitFor({ state: "detached", timeout: 10_000 });
        const joined = await shot("joined");
        if (joined.rows.join() !== "joined,kept,gone") fail("joined", `the section lists ${joined.rows.join()}`);
        if (joined.counted !== String(joined.rows.length) || !joined.sheet?.includes(String(joined.rows.length))) fail("joined", `${joined.rows.length} rows stand under a count of ${joined.counted} and the title ${joined.sheet}`);
        if (joined.failed) fail("joined", "the section shows a failure line");

        /* Show, with the read held: the sheet closes and nothing is claimed. */
        board.state.record = "hold";
        await show("kept");
        await page.locator("[data-mobile2-sheet='hidden']").waitFor({ state: "detached", timeout: 10_000 });
        await page.waitForTimeout(700);
        const held = await shot("held");
        if (held.receipt) fail("held", `a receipt reads ${held.receipt.text} while the record is not read`);
        if (held.kept || held.done !== before) fail("held", `a card or a count of ${held.done} is drawn for a record that is not read`);

        /* The read refused: said so with Retry, and still no card. */
        board.state.record = "refuse";
        board.state.release();
        await page.locator("[data-mobile2-receipt] [data-mobile2-receipt-undo]").waitFor({ timeout: 10_000 });
        const refused = await shot("refused");
        if (!refused.receipt?.error || !refused.receipt.action || !refused.receipt.text.includes(titles.kept)) fail("refused", `the receipt reads ${JSON.stringify(refused.receipt)}`);
        if (refused.kept || refused.done !== before) fail("refused", "a card is drawn for a record that was not read");

        /* Retry reads the record: the card stands in Done, on the screen, with the count one higher, and only then the board says so. */
        board.state.record = "answer";
        await page.locator("[data-mobile2-receipt] [data-mobile2-receipt-undo]").click();
        await page.waitForFunction((title) => {
          const receipt = document.querySelector("[data-mobile2-receipt]");
          return Boolean(receipt && !receipt.hasAttribute("data-mobile2-receipt-error") && (receipt.textContent ?? "").includes(title));
        }, titles.kept, { timeout: 10_000 });
        const atReceipt = await read(page);
        if (!atReceipt.kept || atReceipt.column !== "done") fail("opened", "the success line is drawn without the card in Done");
        /* The pager comes to rest on Done before the frame. */
        await page.waitForFunction(() => {
          const pager = document.querySelector<HTMLElement>("[data-phone-kanban-pager]");
          const column = document.querySelector<HTMLElement>('[data-phone-kanban-column="done"]');
          return Boolean(pager && column && Math.abs(column.getBoundingClientRect().left - pager.getBoundingClientRect().left) < 1);
        }, undefined, { timeout: 10_000 });
        const opened = await shot("opened");
        if (opened.column !== "done" || opened.active !== "done") fail("opened", `the card stands in ${opened.column} with ${opened.active} on screen`);
        if (Number(opened.done) !== Number(before) + 1) fail("opened", `Done counts ${opened.done} after ${before}`);
        if (!opened.kept || opened.kept.left < -0.5 || opened.kept.top < 0 || opened.kept.right > opened.screen.width + 0.5 || opened.kept.bottom > opened.screen.height) fail("opened", `the card is off the screen: ${JSON.stringify(opened.kept)}`);
        if (opened.receipt?.box && (opened.receipt.box.left < 0 || opened.receipt.box.right > opened.screen.width || opened.receipt.box.bottom > opened.screen.height)) fail("opened", "the receipt leaves the screen");
        if (opened.receipt?.action) fail("opened", "the success line offers an action");

        /* A task the server no longer answers: said so, with no Retry and no card. */
        await page.locator("[data-mobile2-receipt]").waitFor({ state: "detached", timeout: 10_000 });
        await openSheet();
        const again = await read(page);
        if (again.rows.join() !== "joined,gone") fail("gone", `the section lists ${again.rows.join()} beside the opened card`);
        await show("gone");
        await page.waitForFunction((title) => (document.querySelector("[data-mobile2-receipt]")?.textContent ?? "").includes(title), titles.gone, { timeout: 10_000 });
        const gone = await shot("gone");
        if (gone.gone) fail("gone", "a card is drawn for a task that is gone");
        if (!gone.receipt?.error || gone.receipt.action) fail("gone", `the receipt reads ${JSON.stringify(gone.receipt)}`);
        if (gone.column !== "done" || Number(gone.done) !== Number(before) + 1) fail("gone", "the opened card left Done or its count moved");

        /* The task that finished in a hidden group: one Show stands its own card in Done, counted once, and only then the board says so. */
        await page.locator("[data-mobile2-receipt]").waitFor({ state: "detached", timeout: 10_000 });
        await openSheet();
        const listedGroup = await read(page);
        if (listedGroup.rows.join() !== "joined,gone" || listedGroup.hiddenGroups.length) fail("group", `the sheet lists ${listedGroup.rows.join()} and the hidden groups ${listedGroup.hiddenGroups.join()}`);
        await show("joined");
        await page.waitForFunction((title) => {
          const receipt = document.querySelector("[data-mobile2-receipt]");
          return Boolean(receipt && !receipt.hasAttribute("data-mobile2-receipt-error") && (receipt.textContent ?? "").includes(title));
        }, titles.joined, { timeout: 10_000 });
        const atGroupReceipt = await read(page);
        if (!atGroupReceipt.joined || atGroupReceipt.joinedColumn !== "done") fail("group", "the success line is drawn without the card in Done");
        const group = await shot("group");
        if (group.joinedColumn !== "done" || group.active !== "done") fail("group", `the card stands in ${group.joinedColumn} with ${group.active} on screen`);
        if (Number(group.done) !== Number(before) + 2) fail("group", `Done counts ${group.done} after ${before} and one opened card`);
        if (!group.joined || group.joined.left < -0.5 || group.joined.top < 0 || group.joined.right > group.screen.width + 0.5 || group.joined.bottom > group.screen.height) fail("group", `the card is off the screen: ${JSON.stringify(group.joined)}`);
        if (group.receipt?.action || group.receipt?.error) fail("group", `the receipt reads ${JSON.stringify(group.receipt)}`);
        if (pageErrors.length) fail("page", `page errors ${pageErrors.join("; ")}`);
      } catch (error) {
        fail("stopped", error instanceof Error ? error.message.split("\n", 1)[0]! : String(error));
        await page.screenshot({ path: path.join(out, `${name}-stopped.png`) }).catch(() => {});
      } finally {
        board.state.release();
        await context.close();
      }
    }
  } finally { server.stop(); }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ readings, failures }, null, 2) + "\n");
  return { frames: readings.length, failures };
}

/**
 * The answer timer's folded rows (docs/design/legatus/build-plan.md, slice 6),
 * read inside the page for the kanban and phone drivers alike: every folded
 * row under `scope` that carries a timer chip, with its whole title and chip
 * measured from text ranges against the row, the scope and the visible band
 * (under the phone's pinned bar when there is one). Self-contained, so
 * `page.evaluate` can ship it.
 */
export function readTimerFoldedRows(scope: string) {
  const root = document.querySelector<HTMLElement>(scope);
  const frame = root?.getBoundingClientRect();
  const bar = document.querySelector("[data-mobile2-bar]")?.getBoundingClientRect();
  const top = Math.max(0, bar?.bottom ?? 0, frame?.top ?? 0);
  const bottom = Math.min(innerHeight, frame?.bottom ?? innerHeight);
  const rects = (node: Node) => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].filter((rect) => rect.width > 0); };
  const inside = (rect: DOMRect, box: { left: number; right: number; top: number; bottom: number }) =>
    rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5;
  const rows = [...(root?.querySelectorAll<HTMLElement>("[data-decision-row]") ?? [])].filter((row) => row.querySelector("[data-timer-chip]"));
  return rows.map((row) => {
    const box = row.getBoundingClientRect();
    const title = row.querySelector<HTMLElement>("[data-decision-row-title]");
    const chip = row.querySelector<HTMLElement>("[data-timer-chip]")!;
    const titleRects = title ? rects(title) : [];
    const chipRects = rects(chip);
    const band = { left: frame?.left ?? 0, right: frame?.right ?? innerWidth, top, bottom };
    return {
      title: title?.textContent ?? "",
      chip: chip.textContent?.trim() ?? "",
      tone: chip.getAttribute("data-timer-chip"),
      lines: new Set(titleRects.map((rect) => Math.round(rect.top))).size,
      /* A one-line clamp leaves scrollWidth past clientWidth; an ellipsis is drawn, never in the text. */
      clipped: Boolean(title && (title.scrollWidth > title.clientWidth + 0.5 || title.scrollHeight > title.clientHeight + 0.5)),
      titleWhole: titleRects.length > 0 && titleRects.every((rect) => inside(rect, box) && inside(rect, band)),
      chipWhole: chipRects.length > 0 && chipRects.every((rect) => inside(rect, box) && inside(rect, band)),
      overlap: titleRects.some((a) => chipRects.some((b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5)),
      pulsing: getComputedStyle(chip.querySelector("[data-timer-ring]") ?? chip).animationName !== "none",
    };
  });
}

/** Whether every text range of `selector`'s element sits on one line (their vertical
    centres agree, so a smaller badge on the same line still counts), and inside the viewport. */
export function readOneLine(selector: string) {
  const node = document.querySelector<HTMLElement>(selector);
  if (!node) return null;
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
  const centres = rects.map((rect) => (rect.top + rect.bottom) / 2);
  return {
    text: node.textContent?.trim() ?? "",
    oneLine: rects.length > 0 && Math.max(...centres) - Math.min(...centres) < 3,
    inView: rects.every((rect) => rect.left >= -0.5 && rect.right <= innerWidth + 0.5),
  };
}

/** What of the voice companion is drawn, and how much of it stands over each surface it must keep off and over what
    the page shows there: its lines of text and its pictures. Read by what the surfaces are (a header, the form that
    holds the message field), not by the companion's own list. */
export async function readVoiceOverlap(page: Page) {
  return page.evaluate(() => {
    /* What a scrolling ancestor cuts away is not on screen. */
    const cut = (node: Element, box: DOMRect) => {
      let left = box.left, top = box.top, right = box.right, bottom = box.bottom;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const clip = parent.getBoundingClientRect();
        left = Math.max(left, clip.left); top = Math.max(top, clip.top); right = Math.min(right, clip.right); bottom = Math.min(bottom, clip.bottom);
      }
      return right - left < 1 || bottom - top < 1 ? [] : [{ x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) }];
    };
    const drawn = (node: Element) => node.checkVisibility?.({ checkVisibilityCSS: true, checkOpacity: true }) !== false;
    const boxes = (nodes: Iterable<Element>) => [...nodes].flatMap((node) => (drawn(node) ? cut(node, node.getBoundingClientRect()) : []));
    const parts = boxes(document.querySelectorAll("[data-voice-companion] .vc-block, [data-voice-companion] .vc-shape, [data-phone-voice-head]"));
    const own = (node: Element) => node.closest("[data-voice-companion], [data-phone-voice], [data-phone-voice-head]") !== null;
    const covered = (rects: ReturnType<typeof boxes>) => Math.round(rects.reduce((sum, box) => sum + parts.reduce((area, part) => {
      const width = Math.min(box.x + box.width, part.x + part.width) - Math.max(box.x, part.x);
      const height = Math.min(box.y + box.height, part.y + part.height) - Math.max(box.y, part.y);
      return area + (width > 0 && height > 0 ? width * height : 0);
    }, 0), 0));
    const over = (selector: string) => covered(boxes([...document.querySelectorAll(selector)].filter((node) => !own(node))));
    const lines: ReturnType<typeof boxes> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !node.nodeValue?.trim() || parent.closest("style, script, .sr-only") || own(parent)) continue;
      /* A wrapper with `display: contents` has no box of its own and reads as hidden. */
      let shown: Element = parent;
      while (shown.parentElement && getComputedStyle(shown).display === "contents") shown = shown.parentElement;
      if (!drawn(shown)) continue;
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) lines.push(...cut(parent, line).filter((rect) => rect.width > 1 && rect.height > 1));
    }
    return {
      parts,
      /* The phone's conversation keeps the head a place in the composer's own row. */
      docked: document.querySelector("form:has([data-composer-field]) [data-phone-voice-head]") !== null,
      over: { header: over("header, [data-legatus-lines]"), controls: over("button, a[href], textarea, input, select"), composer: over("form:has([data-composer-field]):not(:has([data-phone-voice-head]))"), forms: over("[data-decision-column]"),
        text: covered(lines), pictures: over("svg, img") },
    };
  });
}

/**
 * Runs in the page: what is wrong with the project's accounts panel as drawn. The dialog inside the window, one row per
 * account, no cut or overlapping text, 44 px targets on the phone, even row spacing, a status popover that leaves the
 * panel's text alone, no account that cannot work shown as working or next, no scrolling while the window has room, a
 * barred box dimmer than a live one, its reason said once, and two labels of one row standing apart from its quota.
 */
export function measureProjectAccountsPanel(): string[] {
  const panel = document.querySelector<HTMLElement>("[data-project-accounts-panel]")!;
  const phone = innerWidth === 390;
  const bounds = panel.getBoundingClientRect();
  const errors: string[] = [];
  if (bounds.left < 0 || bounds.right > innerWidth || bounds.top < 0 || bounds.bottom > innerHeight || panel.scrollWidth > panel.clientWidth) {
    errors.push(`the dialog leaves the window or scrolls sideways: ${[bounds.left, bounds.top, bounds.right, bounds.bottom, panel.scrollWidth, panel.clientWidth].join(" ")}`);
  }
  if (!phone && panel.scrollHeight > panel.clientHeight + 1 && bounds.height < innerHeight - 17) errors.push(`rows are out of sight while the window has room: ${panel.scrollHeight}/${panel.clientHeight} in ${innerHeight}`);
  for (const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    /* The light theme's own disabled box is already pale; the dark one keeps a live box's fill. */
    const dimmed = Number(getComputedStyle(box).opacity) < 0.6;
    if (dimmed !== (box.disabled && matchMedia("(prefers-color-scheme: dark)").matches)) errors.push(`a ${box.disabled ? "barred" : "live"} box is drawn as the other kind: ${box.getAttribute("aria-label")}`);
  }
  if (panel.querySelectorAll("[data-account-barred]").length > 1) errors.push("the workspace's reason is repeated");
  const names = [...panel.querySelectorAll("[data-account-name]")];
  if (new Set(names.map((name) => name.textContent)).size !== names.length) errors.push("an account is drawn twice");
  if (new Set(names.map((name) => getComputedStyle(name).fontSize)).size > 1) errors.push("names differ in size");
  const rects = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter((rect) => rect.width && rect.height);
  };
  const header = panel.querySelector("header")!.getBoundingClientRect();
  const sticky = [...panel.querySelectorAll<HTMLElement>("[data-project-accounts-alert]")].filter((item) => getComputedStyle(item).position === "sticky").map((item) => item.getBoundingClientRect().bottom);
  const top = Math.max(header.bottom, ...sticky);
  const above: number[] = [];
  const below: number[] = [];
  for (const row of panel.querySelectorAll<HTMLElement>("[data-account-row]")) {
    const id = row.dataset.accountRow;
    if (row.querySelector('[data-account-reason]:not([data-account-reason="no_data"])') && (row.dataset.current || row.dataset.next)) errors.push(`${id} cannot work and is marked`);
    const name = rects(row.querySelector("[data-account-name]")!.firstChild!);
    const line = row.querySelector("[data-limit-row] > span:first-child, [data-account-reason]");
    const assignment = row.querySelector("[data-account-assignment]");
    if (!line || !name.length) { errors.push(`${id} says nothing under its name`); continue; }
    const words = assignment ? rects(assignment.lastElementChild!) : [];
    above.push(name[0]!.top - row.getBoundingClientRect().top);
    below.push(rects(line)[0]!.top - Math.max(name.at(-1)!.bottom, words.at(-1)?.bottom ?? 0));
    if (!phone && assignment?.childElementCount === 2) {
      const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
      const step = middle(rects(line)[0]!) - middle(words[0]!);
      if (step < 24) errors.push(`${id}: its labels run into its quota, ${step.toFixed(1)} px apart`);
    }
    const tick = row.querySelector("[data-account-choice]")?.closest("label")?.getBoundingClientRect();
    const dot = row.querySelector("[data-account-status]")!.getBoundingClientRect();
    const toggle = row.querySelector("[data-account-toggle]")!.getBoundingClientRect();
    if ((tick && dot.left < tick.right - 0.5) || toggle.left < dot.right - 0.5) errors.push(`${id}: the row's targets overlap`);
  }
  for (const [what, values] of [["above names", above], ["below names", below]] as const) {
    if (values.length && Math.max(...values) - Math.min(...values) > (phone ? 5 : 8)) errors.push(`uneven spacing ${what}: ${values.map((value) => value.toFixed(1)).join(", ")}`);
  }
  const drawn: { rect: DOMRect; text: string }[] = [];
  const text = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
  while (text.nextNode()) {
    const node = text.currentNode;
    if (!node.textContent?.trim() || !node.parentElement || node.parentElement.closest("svg")) continue;
    /* The panel's own: on the board it hangs inside the bar, which is a header too. */
    const pin = node.parentElement.closest("header, [data-project-accounts-alert]");
    const pinned = pin !== null && panel.contains(pin);
    for (const rect of rects(node)) {
      /* Rows scrolled under the header or past the foot are not on screen. */
      if (!pinned && panel.scrollHeight > panel.clientHeight + 1 && (rect.bottom > bounds.bottom || rect.top < top)) continue;
      if (rect.left < bounds.left || rect.right > bounds.right || rect.top < bounds.top || rect.bottom > bounds.bottom) errors.push(`cut: ${node.textContent} at ${rect.top.toFixed(1)}–${rect.bottom.toFixed(1)} in ${bounds.top.toFixed(1)}–${bounds.bottom.toFixed(1)}, scrolls ${panel.scrollHeight}/${panel.clientHeight}`);
      const other = drawn.find((item) => Math.min(rect.right, item.rect.right) - Math.max(rect.left, item.rect.left) > 1 && Math.min(rect.bottom, item.rect.bottom) - Math.max(rect.top, item.rect.top) > 1);
      if (other) errors.push(`overlap: ${node.textContent} over ${other.text}`);
      drawn.push({ rect, text: node.textContent });
    }
  }
  for (const item of panel.querySelectorAll<HTMLElement>("[data-account-line], h2, h3, p, button, label")) {
    if (item.scrollWidth > item.clientWidth + 1 && item.clientWidth > 0 && getComputedStyle(item).overflowX !== "visible") errors.push(`clipped: ${item.textContent}`);
  }
  if (phone) for (const target of panel.querySelectorAll<HTMLElement>("button, label")) {
    const rect = target.getBoundingClientRect();
    if (rect.width && (rect.height < 43.5 || rect.width < 43.5)) errors.push(`small target ${rect.width.toFixed(0)}×${rect.height.toFixed(0)}: ${target.outerHTML.slice(0, 90)}`);
  }
  const popover = document.querySelector("[data-account-status-popover]")?.getBoundingClientRect();
  if (popover && (popover.left < 0 || popover.right > innerWidth || popover.top < 0 || popover.bottom > innerHeight)) errors.push("the status popover leaves the window");
  if (panel.querySelectorAll(".bg-brand").length > 1) errors.push("two filled buttons");
  return errors;
}

type NewAgentView = { width: number; height: number; scheme: "light" | "dark"; lang: "en" | "uk" };
interface NewAgentWalk {
  page: Page;
  phone: boolean;
  /** Picks from the project's or the agent's list: a menu on the desktop, a sheet on the phone. */
  pick: (of: "project" | "agent", id: string) => Promise<void>;
  /** Opens what the agent receives. */
  contents: () => Promise<void>;
  write: () => Promise<void>;
  start: () => Promise<void>;
  /** The phone's keyboard, which shrinks the visual viewport alone. */
  keyboard: () => Promise<void>;
  rule: (enter: boolean) => Promise<void>;
}
const newAgentClean = (page: Page) => page.click("[data-start-figure='clean']");
const newAgentRole = (page: Page, role: string) => page.click(`[data-role-choice='${role}']`);
/** Every state of the New agent window (docs/design/new-agent-window/clean-mode, look 1), reached through its own controls. */
const NEW_AGENT_STATES: readonly { name: string; seed?: string; only?: "phone" | "desktop"; act?: (walk: NewAgentWalk) => Promise<void> }[] = [
  { name: "opened" },
  { name: "clean", act: async ({ page, pick }) => { await newAgentClean(page); await pick("project", "atlas"); } },
  { name: "role", act: async ({ page, pick, write }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "architect"); await write(); } },
  { name: "contents", act: async ({ page, pick, write, contents, rule }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "architect"); await write(); await contents(); await rule(true); } },
  { name: "rules", act: async ({ page, write, contents }) => { await newAgentClean(page); await newAgentRole(page, "builder"); await write(); await contents(); await page.click("[data-read-rules]"); } },
  { name: "rules-all", only: "desktop", act: async ({ page, pick, write, contents, rule }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "builder"); await write(); await contents(); await rule(true); await page.click("[data-read-rules]"); await page.click("[data-more-rules]"); } },
  { name: "writing-rule", act: async ({ page, pick, write, contents, rule }) => { await newAgentClean(page); await pick("project", "atlas"); await write(); await contents(); await rule(false); } },
  { name: "home-clean", act: async ({ page, contents }) => { await newAgentClean(page); await contents(); } },
  { name: "usual-project", act: async ({ pick, write, contents }) => { await pick("project", "atlas"); await write(); await contents(); } },
  { name: "claude-repo", act: async ({ page, pick, write }) => { await newAgentClean(page); await pick("project", "atlas"); await page.click("[data-repository-switch]"); await write(); } },
  { name: "codex-repo", act: async ({ page, pick, write }) => {
    await newAgentClean(page); await pick("project", "atlas"); await pick("agent", "codex/"); await newAgentRole(page, "merger"); await page.click("[data-repository-switch]"); await write();
  } },
  { name: "projects", act: async ({ page }) => { await page.click("[data-pick='project']"); } },
  { name: "agents", act: async ({ page }) => { await newAgentClean(page); await page.click("[data-pick='agent']"); } },
  { name: "refused", seed: "window-refused", act: async ({ page, pick, write, start }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "deployer"); await write(); await start(); await page.waitForSelector("[data-start-error]"); } },
  { name: "starting", act: async ({ page, write, start }) => { await newAgentClean(page); await write(); await start(); } },
  { name: "started", act: async ({ page, pick, write, start }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "architect"); await write(); await start(); await newAgentAnswered(page); } },
  { name: "started-usual", act: async ({ page, write, start }) => { await write(); await start(); await newAgentAnswered(page); } },
  { name: "started-clean", act: async ({ page, write, start }) => { await newAgentClean(page); await write(); await start(); await newAgentAnswered(page); } },
  { name: "received", act: async ({ page, pick, write, start, contents, rule, phone }) => {
    await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "architect"); await write(); await contents(); await rule(true);
    if (phone) await page.keyboard.press("Escape");
    await start(); await newAgentAnswered(page); await page.click("[data-start-received]"); await page.waitForSelector("[data-start-received-list] [data-read-rules]");
  } },
  { name: "received-all", only: "desktop", act: async ({ page, write, start }) => {
    await write(); await start(); await newAgentAnswered(page); await page.click("[data-start-received]"); await page.click("[data-start-received-list] [data-read-rules]"); await page.click("[data-start-received-list] [data-more-rules]");
  } },
  { name: "keyboard", only: "phone", act: async ({ page, pick, write, keyboard }) => { await newAgentClean(page); await pick("project", "atlas"); await newAgentRole(page, "architect"); await write(); await keyboard(); } },
  { name: "keyboard-usual", only: "phone", act: async ({ write, keyboard }) => { await write(); await keyboard(); } },
  { name: "keyboard-started", only: "phone", act: async ({ page, write, start, keyboard }) => { await newAgentClean(page); await write(); await start(); await newAgentAnswered(page); await page.locator("[data-new-agent-screen] textarea").first().focus(); await keyboard(); } },
];
const newAgentAnswered = async (page: Page) => {
  await page.waitForSelector("[data-start-received]");
  await page.waitForFunction(() => /1,204|1204/.test(document.querySelector("[data-nav-window='new-agent'], [data-new-agent-screen]")?.textContent ?? ""), null, { timeout: 25_000 });
};

/** What a frame of the window must hold: words whole and readable, controls big enough to press, the question and Start in sight. */
const readNewAgentFrame = (page: Page, phone: boolean) => page.evaluate((phone) => {
  const problems = new Set<string>();
  const place = document.querySelector<HTMLElement>("[data-nav-window='new-agent'], [data-new-agent-screen]");
  if (!place) return ["the window is not drawn"];
  const over = [...document.querySelectorAll<HTMLElement>("[data-mobile2-sheet], [data-drop-menu]")].filter((entry) => entry.getClientRects().length);
  const bottom = window.visualViewport?.height ?? innerHeight;
  const clipOf = (owner: Element) => {
    const clip = { left: 0, top: 0, right: innerWidth, bottom };
    for (let box: Element | null = owner; box && box !== document.body; box = box.parentElement) {
      const style = getComputedStyle(box);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const edge = box.getBoundingClientRect();
      clip.left = Math.max(clip.left, edge.left); clip.right = Math.min(clip.right, edge.right);
      /* A list that is read paints whole lines only, and says how much of its box it leaves out. */
      clip.top = Math.max(clip.top, edge.top + Number((box as HTMLElement).dataset.cutAbove ?? 0)); clip.bottom = Math.min(clip.bottom, edge.bottom - Number((box as HTMLElement).dataset.cutBelow ?? 0));
    }
    return clip;
  };
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const rgba = (color: string) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data] as [number, number, number, number]; };
  const light = ([r, g, b]: readonly number[]) => { const [x, y, z] = [r!, g!, b!].map((value) => { const part = value / 255; return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; }); return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!; };
  for (const root of [place, ...over]) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement!;
      if (!node.textContent?.trim() || owner.closest(".sr-only, style, [data-log-feed-scroller]") || !owner.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const text = node.textContent.trim().slice(0, 50);
      const range = document.createRange();
      range.selectNodeContents(node);
      const clip = clipOf(owner);
      let seen = false;
      for (const box of range.getClientRects()) {
        if (box.width < 0.5 || box.bottom <= clip.top + 1 || box.top >= clip.bottom - 1) continue;
        seen = true;
        const ellipsis = getComputedStyle(owner).textOverflow === "ellipsis" && (owner.title === node.textContent || owner.matches("[data-mobile2-title-text]"));
        if (!ellipsis && (box.left < clip.left - 1 || box.right > clip.right + 1)) problems.add(`«${text}» is cut at the side`);
        if (!phone && root === place && (box.top < clip.top - 1.5 || box.bottom > clip.bottom + 1.5)) problems.add(`«${text}» is cut in half`);
      }
      if (!seen || owner.closest(":disabled")) continue;
      let back = [255, 255, 255];
      for (let box: Element | null = owner; box; box = box.parentElement) { const color = rgba(getComputedStyle(box).backgroundColor); if (color[3] > 250) { back = color; break; } }
      const [one, two] = [light(rgba(getComputedStyle(owner).color)), light(back)].sort((a, b) => b - a) as [number, number];
      const contrast = (one + 0.05) / (two + 0.05);
      if (contrast < 4.5) problems.add(`«${text}» has a contrast of ${contrast.toFixed(2)}`);
    }
  }
  const form = place.querySelector<HTMLElement>("[data-start-form]");
  const small = phone ? 44 : 24;
  for (const control of (form ?? place).querySelectorAll<HTMLElement>(form ? "button" : "[data-start-received], [data-start-close], [data-mobile2-back]")) {
    const box = control.getBoundingClientRect();
    if (box.height && box.height < small - 0.5) problems.add(`«${(control.getAttribute("aria-label") ?? control.textContent)?.slice(0, 40)}» is ${Math.round(box.height)} px high`);
  }
  if (form && !over.some((entry) => entry.matches("[data-mobile2-sheet]"))) {
    for (const [what, selector, least] of [["the question", "[data-start-question]", 40], ["Start", "[data-start-agent]", 28]] as const) {
      const element = form.querySelector<HTMLElement>(selector)!, box = element.getBoundingClientRect(), clip = clipOf(element);
      const height = Math.min(box.bottom, clip.bottom) - Math.max(box.top, clip.top);
      if (height < Math.min(least, box.height - 0.5) || (what === "Start" && height < box.height - 1)) problems.add(`${what} shows ${Math.round(height)} of ${Math.round(box.height)} px`);
    }
  }
  if (document.documentElement.scrollWidth > innerWidth + 1) problems.add("the page scrolls sideways");
  for (const list of place.querySelectorAll<HTMLElement>("*")) if (/auto|scroll/.test(getComputedStyle(list).overflowX) && list.scrollWidth > list.clientWidth + 1 && !list.closest("[data-log-feed-scroller]")) problems.add("a part of the window scrolls sideways");
  if (!phone && !place.contains(document.activeElement) && !over.some((entry) => entry.contains(document.activeElement))) problems.add("the focus is outside the window");
  return [...problems];
}, phone);

/** Draws every state of the New agent window at one size and reads each frame. `only` narrows it by the frame's name. */
export async function captureNewAgentWindow(browser: Browser, base: string, out: string, { width, height, scheme, lang }: NewAgentView, only: RegExp | null): Promise<{ frames: string[]; failures: string[] }> {
  const phone = width < 640;
  const question = lang === "uk" ? "Чому два експорти за той самий місяць мають різні підсумки?" : "Why do two exports of the same month have different totals?";
  const own = lang === "uk" ? "Покажи розрахунок, перш ніж щось міняти." : "Show the calculation before you change anything.";
  const frames: string[] = [], failures: string[] = [];
  const states = NEW_AGENT_STATES.filter((state) => !state.only || (state.only === "phone") === phone);
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let state = states.shift(); state; state = states.shift()) {
      const frame = `${width}x${height}-${scheme}-${lang}-${state.name}`;
      if (only && !only.test(frame)) continue;
      const { context, page, pageErrors } = await openFixture(browser, `${base}?scenario=new-agent&rail=many&naseed=${state.seed ?? "window"}`, { width, height }, scheme, lang, "reduce", phone);
      try {
        const field = "[data-start-question]";
        const walk: NewAgentWalk = {
          page, phone,
          pick: async (of, id) => {
            await page.click(`[data-pick='${of}']`);
            await page.locator(`[data-drop-choice^='${id}'], [data-start-choice^='${id}']`).first().click();
            if (phone) await page.waitForSelector("[data-start-choice]", { state: "detached" });
          },
          contents: async () => { await page.click("[data-start-gets] [data-start-contents]"); await page.waitForSelector("[data-parts]"); },
          write: async () => { await page.fill(field, question); },
          start: async () => { await page.waitForSelector("[data-start-agent]:not([disabled])"); await page.click("[data-start-agent]"); },
          keyboard: async () => {
            await page.evaluate(() => { const visual = window.visualViewport!; Object.defineProperty(visual, "height", { configurable: true, value: 508 }); visual.dispatchEvent(new Event("resize")); });
          },
          rule: async (enter) => { await page.click("[data-add-rule]"); await page.fill("[data-rule-field]", own); if (enter) await page.keyboard.press("Enter"); },
        };
        await page.waitForSelector(phone ? "[data-mobile2-open='projects']" : "[data-rail-new-agent]", { timeout: 30_000 });
        await page.addStyleTag({ content: "[data-attention-toast], [data-telemetry-notice], [role='tooltip'] { display: none !important; }" });
        if (phone) { await page.click("[data-mobile2-open='projects']"); await page.click("[data-mobile2-new-agent]"); } else await page.click("[data-rail-new-agent]");
        await page.waitForSelector(field);
        await state.act?.(walk);
        if (!phone) await page.mouse.move(4, height - 4);
        await page.waitForTimeout(450);
        await page.screenshot({ path: path.join(out, `${frame}.png`) });
        frames.push(frame);
        for (const problem of await readNewAgentFrame(page, phone)) failures.push(`${frame}: ${problem}`);
        if (pageErrors.length) failures.push(`${frame}: ${pageErrors.join(" | ")}`);
      } catch (error) {
        failures.push(`${frame}: ${(error as Error).message.split("\n").slice(0, 3).join(" ")}`);
        await page.screenshot({ path: path.join(out, `${frame}.failed.png`) }).catch(() => {});
      } finally { await context.close().catch(() => {}); }
    }
  }));
  return { frames, failures };
}

/** The open list of the desktop's window, as it stands at one moment. */
const readNewAgentRules = (page: Page) => page.evaluate(() => {
  const px = (value: number) => Math.round(value * 10) / 10;
  const place = document.querySelector<HTMLElement>("[data-nav-window='new-agent']")!;
  const list = place.querySelector<HTMLElement>("[data-reading-list]")!;
  const box = list.getBoundingClientRect();
  const top = box.top + Number(list.dataset.cutAbove ?? 0), bottom = box.bottom - Number(list.dataset.cutBelow ?? 0);
  const range = document.createRange();
  const shown: string[] = [], all: string[] = [];
  let first = Infinity, last = 0;
  const texts = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    range.selectNodeContents(texts.currentNode);
    const owner = texts.currentNode.parentElement!.closest("li");
    const rule = owner ? [...list.querySelectorAll("li")].indexOf(owner) : -1;
    [...range.getClientRects()].forEach((line, index) => {
      if (rule >= 0) all.push(`${rule}.${index}`);
      if (line.top < top - 0.5 || line.bottom > bottom + 0.5) return;
      if (rule >= 0) shown.push(`${rule}.${index}`);
      first = Math.min(first, line.top); last = Math.max(last, line.bottom);
    });
  }
  const row = list.querySelector("[data-read-rules]")!.closest("[data-part]")!.getBoundingClientRect();
  const more = list.scrollHeight - list.scrollTop - list.clientHeight > 1;
  const frame = place.getBoundingClientRect(), start = place.querySelector("[data-start-agent]")!.getBoundingClientRect();
  return {
    /* What stands still while the list scrolls. */
    still: [frame.top, frame.height, start.top, box.top, box.height].map(px).join(" "),
    height: Math.round(frame.height), room: Math.round(innerHeight - 88), list: Math.round(box.height),
    shown, all, row: row.top >= top - 0.5 && row.bottom <= bottom + 0.5,
    blank: { above: Math.round(first - box.top), below: Math.round(box.bottom - (more ? 30 : 0) - last) },
    more, said: Boolean(place.querySelector("[data-below]")), top: list.scrollTop,
  };
});

/**
 * Reads the learned rules before the start, as a person does: the press, «more», down to the end by the wheel and back.
 * The first rules stand under their row, every line of every rule is whole at some step in both directions, no step
 * leaves a gap, and the window, the list and Start keep their places all the way.
 */
export async function walkNewAgentRules(browser: Browser, base: string, out: string, { width, height, scheme, lang, clean, own, long }: NewAgentView & { clean: boolean; own: boolean; long: boolean }): Promise<string[]> {
  const name = `${width}x${height}-${scheme}-${lang}-read-${clean ? "clean" : "usual"}-${long ? "long" : "short"}${own ? "-own" : ""}`;
  const failures: string[] = [];
  const { context, page, pageErrors } = await openFixture(browser, `${base}?scenario=new-agent&rail=many&naseed=window${long ? "&narules=long" : ""}`, { width, height }, scheme, lang, "reduce");
  const fail = (step: string, words: string) => failures.push(`${name}: ${step}: ${words}`);
  const settle = () => page.waitForTimeout(180);
  const look = async (step: string, frame = false) => {
    await settle();
    const now = await readNewAgentRules(page);
    if (frame) await page.screenshot({ path: path.join(out, `${name}-${step}.png`) });
    if (now.more !== now.said) fail(step, now.more ? "nothing says there is more" : "the foot says there is more at the end");
    if (now.blank.above > 36 || now.blank.below > 36) fail(step, `a gap of ${now.blank.above} px above and ${now.blank.below} px below`);
    if (now.more && now.height < now.room - 1) fail(step, `the window is ${now.height} px high and has room for ${now.room}`);
    for (const problem of await readNewAgentFrame(page, false)) fail(step, problem);
    return now;
  };
  try {
    await page.waitForSelector("[data-rail-new-agent]", { timeout: 30_000 });
    await page.addStyleTag({ content: "[data-attention-toast], [data-telemetry-notice], [role='tooltip'] { display: none !important; }" });
    await page.click("[data-rail-new-agent]");
    await page.waitForSelector("[data-start-question]");
    if (clean) { await newAgentClean(page); await newAgentRole(page, "architect"); }
    await page.click("[data-pick='project']");
    await page.locator("[data-drop-choice^='atlas']").first().click();
    await page.click("[data-start-gets] [data-start-contents]");
    if (own) { await page.click("[data-add-rule]"); await page.fill("[data-rule-field]", lang === "uk" ? "Коротко." : "Be brief."); await page.keyboard.press("Enter"); }
    await page.click("[data-read-rules]");
    for (const step of ["1-pressed", "2-more"]) {
      if (step === "2-more") {
        await page.locator("[data-more-rules]").scrollIntoViewIfNeeded();
        await page.click("[data-more-rules]");
      }
      const now = await look(step, true);
      if (step === "1-pressed" && !(now.row && now.shown.includes("0.0"))) fail(step, `the first rule is out of sight under its row; shown: ${now.shown.join(" ") || "none"}`);
      if (now.shown.length < 3) fail(step, `${now.shown.length} lines of the rules are in sight`);
    }
    await page.locator("[data-reading-list]").hover();
    const still = (await readNewAgentRules(page)).still;
    for (const [way, delta] of [["down", 60], ["up", -60]] as const) {
      if (way === "down") { await page.locator("[data-reading-list]").evaluate((list) => { list.scrollTop = 0; }); }
      const seen = new Set<string>();
      let lines: string[] = [];
      for (let step = 0, before = -1; step < 200; step += 1) {
        const now = await look(`${way}-${step}`, step === 4);
        if (now.still !== still) fail(`${way}-${step}`, `the window moved: ${still} -> ${now.still}`);
        now.shown.forEach((line) => seen.add(line));
        lines = now.all;
        if (now.top === before) break;
        before = now.top;
        await page.mouse.wheel(0, delta);
      }
      const missed = lines.filter((line) => !seen.has(line));
      if (missed.length || !lines.length) fail(way, `never whole: ${missed.join(" ")} of ${lines.length} lines`);
      await look(way === "down" ? "3-end" : "4-top", true);
    }
    if (pageErrors.length) fail("page", pageErrors.join(" | "));
  } catch (error) {
    fail("walk", (error as Error).message.split("\n").slice(0, 3).join(" "));
    await page.screenshot({ path: path.join(out, `${name}.failed.png`) }).catch(() => {});
  } finally { await context.close().catch(() => {}); }
  return failures;
}
