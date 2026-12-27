import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { candidateBrowserBreaches } from "./candidateBrowser";
import { candidateBrowserExecutable, measureBoardInBrowser, serverLoopProbe } from "./candidateBrowserRun";
import { candidatePerformanceBreaches, CANDIDATE_PERFORMANCE_BOUNDS, type CandidatePerformanceEvidence } from "./candidatePerformance";
import { ViewerDeploymentCoordinator } from "./deployment";
import { HostCommandViewerDeploymentAdapter } from "./deploymentAdapter";
import { passingCandidatePerformanceMeasurements } from "./fixtures/candidatePerformanceMeasurements";
import { FakeDeploymentAdapter, healthy } from "./fixtures/fakeDeploymentAdapter";
import { RuntimeJournal } from "./journal";

/* #2761: the gate's browser helper, driven against a board that is fast in
   every way but one. The page polls `/api/files`, asks for its host targets
   and its runtime snapshot once, and holds an event stream open, as the board
   does. Clean, it passes; with `/api/tmux/targets` never answering,
   or `/api/runtime/snapshot` answering 503, the helper refuses it. A server
   loop held for 800 ms with successful requests produces a timing warning.
   The real host-command adapter and coordinator enforce those outcomes.
   The board is its own process carrying the gate's event-loop probe, as the
   production server does. Needs a Chromium (`CHROME_BIN` or the image's own). */

const browser = candidateBrowserExecutable();
const WINDOW_MS = 12_000;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-candidate-browser-"));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

type Fault = "none" | "stalled-targets" | "late-targets" | "snapshot-503" | "held-server" | "attention-errors" | "attention-429" | "endless-success" | "endless-300";
const HELD_MS = 800;

const PAGE = `<!doctype html><html><body>
<div data-kanban-board><div data-kanban-card>Synthetic conversation 1</div></div>
<script>
  const files = async () => {
    const url = "/api/files?view=summary";
    const response = await fetch(url);
    await response.json();
    const etag = response.headers.get("ETag");
    if (!etag) return;
    const poll = await fetch(url, { headers: { "If-None-Match": etag } });
    if (poll.status === 304) return;
    await poll.json();
  };
  files();
  setInterval(files, 2000);
  fetch("/api/tmux/targets", { method: "POST", headers: { "content-type": "application/json" }, body: "{\\"reqs\\":[]}" }).catch(() => {});
  fetch("/api/runtime/snapshot").catch(() => {});
  if (window.attentionFault) {
    // Keep an unread answer alive and cancel a second one after headers.
    window.unread = fetch("/api/attention");
    if (window.attentionFault === "attention-errors") {
      fetch("/api/attention?cancel").then(response => response.body.cancel());
    }
  }
  new EventSource("/api/streams");
</script></body></html>`;

/* The board's server, written out and run as a process of its own. */
const board = path.join(directory, "board.ts");
fs.writeFileSync(board, `const fault = process.argv[2];
const page = ${JSON.stringify(PAGE)}.replace("<script>", "<script>window.attentionFault=" +
  JSON.stringify(["attention-errors", "attention-429", "endless-success", "endless-300"].includes(fault) ? fault : null) + ";");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  /* A stalled request stays open until the page gives up, never the server. */
  idleTimeout: 0,
  fetch(request) {
    const route = new URL(request.url).pathname;
    if (route === "/") return new Response(page, { headers: { "content-type": "text/html" } });
    if (route === "/api/files") {
      const headers = fault === "none" ? { ETag: '"board"' } : {};
      if (headers.ETag && request.headers.get("If-None-Match") === headers.ETag) {
        return new Response(null, { status: 304, headers });
      }
      return Response.json({ files: [] }, { headers });
    }
    if (route === "/hold") {
      const from = Date.now();
      const until = performance.now() + 800;
      while (performance.now() < until) {}
      return Response.json({ from, to: Date.now() });
    }
    if (route === "/api/tmux/targets") {
      if (fault === "stalled-targets") return new Promise(() => {});
      if (fault === "late-targets") return new Promise(resolve => setTimeout(() => resolve(Response.json({ targets: {} })), 18000));
      return Response.json({ targets: {} });
    }
    if (route === "/api/runtime/snapshot") return fault === "snapshot-503" ? Response.json({ error: "runtime host is unavailable" }, { status: 503 }) : Response.json({ sessions: [] });
    if (route === "/api/attention") {
      const status = { "endless-success": 200, "endless-300": 300, "attention-429": 429 }[fault] ?? 503;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8192)); } }), {
        status, headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if (route === "/api/streams") {
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": open\\n\\n")); } }), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(server.port);
`);

async function serveBoard(fault: Fault) {
  const probe = serverLoopProbe(path.join(fs.mkdtempSync(path.join(directory, "loop-")), "probe"));
  const child = Bun.spawn([process.execPath, ...probe.preload, board, fault], {
    cwd: directory, env: { ...process.env, ...probe.env }, stdout: "pipe", stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
  reader.releaseLock();
  if (!Number.isInteger(port) || port <= 0) { child.kill(); throw new Error("the board's server did not start"); }
  return { url: `http://127.0.0.1:${port}`, probe, pid: child.pid, stop: async () => { child.kill(); await child.exited; } };
}

/* The two writers the helper starts, each answering thirty quick writes once told to stop. */
const writer = path.join(directory, "writer.ts");
fs.writeFileSync(writer, `const stop = process.argv[process.argv.indexOf("--stop") + 1];
while (!(await Bun.file(stop).exists())) await Bun.sleep(50);
console.log(JSON.stringify({ latencies: Array.from({ length: 30 }, () => 2), failures: 0 }));
`);

async function measure(fault: Fault, probed = true) {
  const board = await serveBoard(fault);
  try {
    expect(board.probe.pid()).toBe(board.pid);
    return await measureBoardInBrowser({
      baseUrl: board.url,
      executablePath: browser,
      server: probed ? board.probe : null,
      onOperating: (remainingMs) => { if (fault === "held-server") setTimeout(() => board.probe.stall(HELD_MS), remainingMs / 3); },
      pins: Array.from({ length: 8 }, () => ({ path: "/sessions/1.jsonl", conversationId: "one", title: "Synthetic conversation 1" })),
      writers: {
        runtime: process.execPath, entry: writer, cwd: directory, env: { ...process.env },
        registry: path.join(directory, "registry.sqlite"), keys: [], stopFile: path.join(directory, `${fault}-stop`),
      },
      windowMs: WINDOW_MS,
    });
  } finally {
    await board.stop();
  }
}

test("the request probe includes the first recovery tick when a block leaves no samples inside the request", async () => {
  const board = await serveBoard("none");
  try {
    const response = await fetch(`${board.url}/hold`);
    const { from, to } = await response.json() as { from: number; to: number };
    const interior = await board.probe.read(from + 100, to - 100);
    expect(interior?.samples).toBe(0);
    const recovered = await board.probe.read(from + 100, to - 100, Date.now());
    expect(recovered?.pid).toBe(board.pid);
    expect(recovered?.samples).toBe(1);
    expect(recovered?.maxMs).toBeGreaterThanOrEqual(780);
    expect(recovered?.recoveredAt).toBeGreaterThanOrEqual(to);
  } finally { await board.stop(); }
}, 30_000);

async function throughCoordinator(measurements: NonNullable<CandidatePerformanceEvidence["measurements"]>) {
  const breaches = candidatePerformanceBreaches(measurements);
  const performance: CandidatePerformanceEvidence = {
    checkedAt: "2026-10-12T00:00:00.000Z", runtime: `bun ${Bun.version}`, bounds: CANDIDATE_PERFORMANCE_BOUNDS,
    measurements, breaches, ok: breaches.length === 0, ...(breaches.length ? { detail: breaches[0] } : {}),
  };
  const store = new RuntimeJournal(path.join(fs.mkdtempSync(path.join(directory, "journal-")), "runtime.sqlite"), { now: () => 1_000 });
  try {
    const adapter = new FakeDeploymentAdapter();
    const serving = adapter.current;
    const host = new HostCommandViewerDeploymentAdapter(async (action) => (action === "verify-candidate" ? {
      ...healthy("http://127.0.0.1/candidate"),
      runtimeHost: {
        checkedAt: "2026-10-12T00:01:00.000Z",
        runtime: "bun 1.4.0",
        succession: { predecessorReadyMs: 1_480, successorTookOverMs: 2_140, completed: true },
        listener: { windowMs: 15_000, polls: 30, answered: 30, abandoned: 15 },
        socket: { polls: 30, answered: 30, abandoned: 15 },
        ok: true,
      },
      performance,
    } : {}));
    adapter.verifyCandidate = async (candidate) => host.verifyCandidate(candidate);
    const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
    const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: `deploy-browser-${breaches.length}-${Date.now()}` });
    if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
    const status = await coordinator.waitForDeployment(receipt.deploymentId);
    return {
      status,
      promoted: adapter.calls.filter((call) => call.startsWith("promote:") || call.startsWith("rollback:")),
      retired: adapter.calls.includes(`retire:${status?.candidate?.container}`),
      servingKept: JSON.stringify(adapter.current) === JSON.stringify(serving),
    };
  } finally {
    store.close();
  }
}

test.skipIf(!browser)("a board with 304 file polls in every view passes the browser bounds", async () => {
  const result = await measure("none");
  expect(result.diagnostics).toHaveLength(8);
  for (const view of result.diagnostics) {
    expect(view.opening.some(row => row.route === "/api/files" && row.status === 304)).toBe(true);
    expect(view.failures).toEqual([]);
  }
  expect(result.measurements).toMatchObject({ filesErrors: 0, apiErrors: 0, apiFirstError: null, apiUnfinished: 0 });
  expect(candidateBrowserBreaches(result.measurements)).toEqual([]);
  expect(result.operatingWindow.fromUtcMs).toBeGreaterThan(0);
  expect(result.operatingWindow.durationMs).toBeGreaterThanOrEqual(WINDOW_MS - Math.min(5000, WINDOW_MS / 3) - 100);
  expect(result.operatingWindow.toUtcMs).toBeGreaterThan(result.operatingWindow.fromUtcMs);
  for (const view of result.diagnostics) {
    expect(view.inputs.map(input => input.totalMs)).toEqual(result.views[view.view]!.inputMs);
    for (const input of view.inputs) {
      expect(input.atUtcMs).toBeGreaterThan(0);
      expect(input.wheelMs).toBeLessThanOrEqual(input.totalMs);
    }
  }
  /* The server's own loop was read over the views' window, a sample every 10 ms. */
  expect(result.measurements.server!.samples).toBeGreaterThan(WINDOW_MS / 40);
  expect(result.measurements.server!.maxMs).toBeLessThan(500);
}, 120_000);

/* The reviewer's reproduction: the server's event loop held once for 800 ms
   under eight views and two writers. Every bound read in the page passes; the
   server's own reading stays diagnostic through the adapter and coordinator. */
test.skipIf(!browser)("a completed browser run with a slow server is promoted with its timing warning", async () => {
  const result = await measure("held-server");
  const { server, ...page } = result.measurements;
  expect(candidateBrowserBreaches({ ...page, server: { samples: 1_000, bootMaxMs: 0, p95Ms: 0, maxMs: 0 } })).toEqual([]);
  expect(server!.maxMs).toBeGreaterThanOrEqual(HELD_MS - 20);
  expect(result.serverStalls.some((stall) => stall.ms >= HELD_MS - 20)).toBe(true);
  const breaches = candidateBrowserBreaches(result.measurements);
  expect(breaches).toHaveLength(1);
  expect(breaches[0]).toMatch(/^server event-loop delay max under the browser views \d+(\.\d+)?ms exceeds 500ms$/);
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status).toMatchObject({ phase: "succeeded", terminal: true });
  expect(outcome.status?.health[0]?.performance?.timingWarnings).toContain(breaches[0]!);
  expect(outcome.promoted).toHaveLength(1);
  expect(outcome).toMatchObject({ retired: false, servingKept: false });
}, 120_000);

test.skipIf(!browser)("a server that carries no probe is not measured, and the candidate is refused", async () => {
  const result = await measure("none", false);
  expect(result.measurements.server).toBeNull();
  expect(candidateBrowserBreaches(result.measurements)).toEqual(["the server's event loop was not measured while the browser views ran"]);
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status).toMatchObject({ phase: "failed", terminal: true });
  expect(outcome).toMatchObject({ promoted: [], retired: true, servingKept: true });
}, 120_000);

test.skipIf(!browser)("an in-flight request completed during the drain permits promotion with a warning", async () => {
  const result = await measure("late-targets");
  expect(result.measurements.apiUnfinished).toBe(0);
  expect(result.measurements.apiMaxMs).toBeGreaterThanOrEqual(18000);
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status).toMatchObject({ phase: "succeeded", terminal: true });
  expect(outcome.status?.health[0]?.performance?.timingWarnings?.some(warning => warning.startsWith("browser /api/tmux/targets "))).toBe(true);
}, 120_000);

test.skipIf(!browser)("a side request left unanswered after draining refuses the candidate and keeps the serving release", async () => {
  const result = await measure("stalled-targets");
  const breaches = candidateBrowserBreaches(result.measurements);
  expect(breaches).toHaveLength(2);
  expect(breaches[0]).toMatch(/^browser \/api\/tmux\/targets \(unanswered\) \d+ms exceeds 10000ms$/);
  expect(breaches[1]).toBe("8 browser API request(s) did not finish");
  expect(result.measurements.apiUnfinished).toBe(8);
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status).toMatchObject({ phase: "failed", terminal: true });
  expect(outcome.status?.error).toContain("8 browser API request(s) did not finish");
  expect(outcome).toMatchObject({ promoted: [], retired: true, servingKept: true });
}, 120_000);

test.skipIf(!browser)("a side request answered 503 refuses the candidate and keeps the serving release", async () => {
  const result = await measure("snapshot-503");
  expect(candidateBrowserBreaches(result.measurements)).toEqual(["8 other browser API request(s) failed, first /api/runtime/snapshot HTTP 503"]);
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status).toMatchObject({ phase: "failed", terminal: true });
  expect(outcome.status?.error).toContain("8 other browser API request(s) failed, first /api/runtime/snapshot HTTP 503");
  expect(outcome).toMatchObject({ promoted: [], retired: true, servingKept: true });
}, 120_000);

test.skipIf(!browser)("unread and cancelled attention errors keep their status and refuse promotion", async () => {
  const result = await measure("attention-errors");
  const error = "16 other browser API request(s) failed, first /api/attention HTTP 503";
  expect(result.measurements).toMatchObject({ apiErrors: 16, apiUnfinished: 0, apiFirstError: "/api/attention HTTP 503" });
  expect(candidateBrowserBreaches(result.measurements)).toContain(error);
  for (const view of result.diagnostics) {
    expect(view.nonSuccess).toHaveLength(1);
    expect(view.nonSuccess).toContainEqual({ route: "/api/attention", status: 503, count: 2 });
    const attention = view.opening.filter(row => row.route === "/api/attention");
    expect(attention.map(row => row.status).sort()).toEqual([503, 503]);
    expect(attention.some(row => row.status === 503 && row.error === "net::ERR_ABORTED")).toBe(true);
    expect(view.failures.filter(row => row.error === "HTTP 503")).toHaveLength(2);
  }
  const outcome = await throughCoordinator({ ...passingCandidatePerformanceMeasurements(), browser: result.measurements });
  expect(outcome.status?.error).toContain(error);
  expect(outcome).toMatchObject({ promoted: [], retired: true, servingKept: true });
}, 120_000);

test.skipIf(!browser)("an unread 429 counts as a failed HTTP answer", async () => {
  const result = await measure("attention-429");
  expect(result.measurements).toMatchObject({ apiErrors: 8, apiUnfinished: 0, apiFirstError: "/api/attention HTTP 429" });
  expect(candidateBrowserBreaches(result.measurements)).toContain("8 other browser API request(s) failed, first /api/attention HTTP 429");
  for (const view of result.diagnostics) {
    expect(view.nonSuccess).toEqual([{ route: "/api/attention", status: 429, count: 1 }]);
    expect(view.failures).toEqual([{ route: "/api/attention", error: "HTTP 429" }]);
  }
}, 120_000);

for (const [fault, status] of [["endless-success", 200], ["endless-300", 300]] as const) {
  test.skipIf(!browser)(`HTTP ${status} headers with an endless body still refuse promotion`, async () => {
    const result = await measure(fault);
    expect(result.measurements).toMatchObject({ apiErrors: 0, apiUnfinished: 8 });
    expect(candidateBrowserBreaches(result.measurements)).toContain("8 browser API request(s) did not finish");
    for (const view of result.diagnostics) expect(view.unfinished).toMatchObject([{ route: "/api/attention" }]);
  }, 120_000);
}

/* The seat-open case says that opening a conversation starts no board. It is
   worth believing only while it can see one that is started. */
test("the seat-open probe counts a board build in the worker's queue and one in the server's own process, by who asked", async () => {
  const prefix = path.join(fs.mkdtempSync(path.join(directory, "seat-")), "probe");
  const probe = serverLoopProbe(prefix);
  const server = path.join(directory, "seat-board.ts");
  fs.writeFileSync(server, `import http from "node:http";
const { GET } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../app/api/files/operatorProjection.ts"))});
http.createServer(async (request, response) => { response.end(String((await GET(new Request("http://127.0.0.1/api/files"))).status)); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
`);
  const { boardCounters, seatBuilds } = await import("./candidateBrowserRun");
  for (const worker of [false, true]) {
    const child = Bun.spawn([process.execPath, ...probe.preload, server], { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "inherit",
      env: { ...process.env, ...probe.env, LLV_CANDIDATE_SEAT_OPEN: "count", LLV_STATE_DIR: fs.mkdtempSync(path.join(directory, "seat-state-")),
        NODE_ENV: "production", ...(worker ? {} : { LLV_FILES_RESPONSE_WORKER_DISABLED: "1" }) } });
    try {
      const reader = child.stdout.getReader();
      const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
      await fetch(`http://127.0.0.1:${port}/api/orchestrator/seat?project=x`);
      const { queue, startedBy, askedBy } = boardCounters(prefix);
      const kind = worker ? "worker" : "inline";
      expect({ inline: queue.inline, worker: queue.worker, attempts: queue.attempts }).toEqual({ inline: worker ? 0 : 1, worker: worker ? 1 : 0, attempts: worker ? 1 : 0 });
      expect(startedBy).toEqual({ [`/api/orchestrator/seat ${kind}`]: 1 });
      expect(seatBuilds({ startedBy, askedBy })).toBeGreaterThan(0);
    } finally { child.kill(); await child.exited; }
  }
}, 60_000);

test("a board request the untouched page does not make is counted against the seat", async () => {
  const { unmatchedBoardRequests, seatBuilds } = await import("./candidateBrowserRun");
  const read = (query: string, route = "/api/files") => ({ route, query, pinned: query.includes("path="), at: 0 });
  const shell = [read("?view=board"), read("?view=board&summary=1")];
  expect(unmatchedBoardRequests([...shell, read("?conversationId=x", "/api/conversations/entry")], shell)).toEqual([]);
  expect(unmatchedBoardRequests([...shell, read("?view=board"), read("?view=board&path=a")], shell).map(({ query }) => query)).toEqual(["?view=board", "?view=board&path=a"]);
  expect(seatBuilds({ askedBy: { "/api/files": 3, schedule: 1 }, startedBy: { "/api/files inline": 1 } })).toBe(0);
});
