import { PrivacyWorkError, privacyFailureCode, privacyFailureOf, type PrivacyFailure } from "@/lib/memory/privacyFailure";
import { privacyWorkTimeoutMs } from "@/lib/memory/privacyRetry";
import { currentOperationLease } from "@/lib/operationLease";
import { observePrivacyWorkerJob, privacyWorkerObservations } from "@/lib/memory/privacyDiagnostics";
import { performanceSpans } from "@/lib/performanceSpans";
import type { PrivacyRequest, PrivacyResult } from "@/lib/memory/privacyWork";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "@/lib/configDir";
import { leasedHelperInput, spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { RoleMemoryRefusal, storedLessonRevision } from "@/lib/memory/roleStore";
import { lastScannedFiles } from "@/lib/scanner/scanCache";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { residentWorkerOverLimit, RESIDENT_WORKER_MIN_AGE_ENV, RESIDENT_WORKER_RSS_LIMIT_ENV } from "@/lib/residentWorkerMemory";
import { stateEvidenceVersion } from "@/lib/state/sqliteStateStore";
import { fileRevision } from "@/lib/state/cachedJsonFile";
import { orchestratorSeatsLegacyPath } from "@/lib/orchestrator/seatStore";
import type { FeedFilter, FeedFiles, ScanPage, LogPage, Position } from "./taskFeed";
import type { PageBuildResult, PageRequest } from "./taskPageBuild";
import { sharedLinkState } from "./runtimeState";

export function taskPageWorkerLaunch(cwd = process.cwd()) {
  const source = path.join(cwd, "src/lib/taskPage.worker.ts");
  const bundled = path.join(cwd, ".next/server/task-page-worker.js");
  if (fs.existsSync(source) && fs.existsSync("/usr/local/bin/bun-container")) return { executable: "/usr/local/bin/bun-container", workerPath: source };
  return { executable: process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun"), workerPath: fs.existsSync(bundled) ? bundled : source };
}
export type TaskPageWorkerRuntime = { cwd?: string; env?: Partial<NodeJS.ProcessEnv>; launch?: ReturnType<typeof taskPageWorkerLaunch>; timeoutMs?: number; onPhase?: (phase: "compile" | "match") => void;
  /** A job that raises the worker's resident set by this much is named in the journal. */
  memoryStepBytes?: number };
/** One job adding this much resident memory is worth a journal line: the kind
 * of job and the sizes, never its content. */
const MEMORY_STEP_BYTES = 256 * 1024 * 1024;
type WorkResult = PageBuildResult | PrivacyResult;
type Job = { id: number; settled: boolean; observation: ReturnType<typeof observePrivacyWorkerJob>; phaseDone?: () => void; finish(error?: Error, result?: WorkResult): void };
type Resident = { child: ChildProcess; closed: Promise<void>; buffer: string; files?: ReturnType<typeof lastScannedFiles>;
  /** When this process was started, how many jobs it answered, and the resident set it last reported. */
  startedAt: number; served: number; rssBytes?: number; rssBefore?: number };
/** A task page worker holds the lesson matchers and a page cache. Above this
 * resident size after a job it is retired and the next job starts a fresh
 * process; `LLV_RESIDENT_WORKER_RSS_LIMIT_MB` overrides it for every worker.
 * A fresh process compiles the matchers again, 17 to 32 seconds on a store
 * of about nine thousand rules, with queued jobs waiting. On that store the
 * worker passes 2 GiB within minutes, which would mean a cold start every
 * five minutes; 6 GiB comes to about one an hour. */
export const TASK_PAGE_WORKER_RSS_LIMIT_BYTES = 6 * 1024 * 1024 * 1024;
const unavailable = (failure: PrivacyFailure = "worker-unavailable") => Object.assign(new PrivacyWorkError(failure), { code: "LESSON_PRIVACY_UNAVAILABLE" });

function idleLogRevision(directory: string): string | null {
  try {
    // The dedicated read connection also observes raw commits and store
    // replacement. Before import, aliases and seats can change outside SQLite.
    const state = stateEvidenceVersion(path.join(directory, "state.sqlite"));
    if (state === "missing") return null;
    // Paths cannot contain NUL, so the joined key stays unambiguous.
    return `${directory}\0${state}\0${fileRevision(path.join(directory, "project-aliases.json"))}\0${fileRevision(orchestratorSeatsLegacyPath())}`;
  } catch { return null; } // Let the worker classify an unavailable store.
}

type IdleLogSource = { revision: string; files: ReturnType<typeof lastScannedFiles> };
const MAX_IDLE_LOGS = 16;

/** One leased, serial lane shared by route bundles. A queue of 16 and a 60s
 * deadline bound work; an idle worker retires after ten minutes, releasing its LRU.
 * A worker failure never falls back to inline or unfiltered task export. */
export class TaskPageWorker {
  private resident: Resident | null = null;
  private active: Job | null = null;
  private tail: Promise<void> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private jobs = new Set<Job>();
  private idleLogSource?: IdleLogSource;
  private idleLogs = new Map<string, { at: number; until: number }>();
  private nextId = 0;
  private idle?: ReturnType<typeof setTimeout>;
  /** Set by shutdown(); this instance never starts another process after it. */
  private stopped = false;
  builds = 0;
  /** Worker processes started, and how many were retired over the memory limit. */
  starts = 0;
  memoryRetirements = 0;
  lastCpu: NodeJS.CpuUsage | null = null;
  constructor(private runtime: TaskPageWorkerRuntime = {}) {}

  build(request: PageRequest, filter: FeedFilter): Promise<PageBuildResult> {
    return this.submit(request, filter) as Promise<PageBuildResult>;
  }
  readLog(after: Position, filter: FeedFilter, directory: string): LogPage | Promise<LogPage> {
    const request = { kind: "log" as const, after };
    if (filter.filePath !== undefined || after.length !== 1) return this.build(request, filter).then(result => result.page as LogPage);
    const revision = idleLogRevision(directory);
    if (revision === null) return this.build(request, filter).then(result => result.page as LogPage);
    const key = JSON.stringify([after[0], filter.self.id, filter.self.prefix, filter.skipPrefix,
      filter.peerTaskWireVersion, filter.includeBoard, filter.includePrototypeReview, [...filter.projects].sort()]);
    const files = lastScannedFiles(), at = filter.now ?? Date.now();
    if (this.idleLogSource?.revision !== revision || this.idleLogSource.files !== files) {
      this.idleLogs.clear();
      this.idleLogSource = { revision, files };
    }
    const source = this.idleLogSource;
    const held = this.idleLogs.get(key);
    if (held && at >= held.at && at < held.until) {
      return { kind: "page", rows: [], cursor: [after[0]], more: false, withheld: [] };
    }
    this.idleLogs.delete(key);
    return this.build(request, { ...filter, now: at }).then(result => {
      // Re-check the inputs after the worker ran. Its page may itself commit
      // omission work, and the scanner or another writer can move independently.
      if (result.idleUntil !== undefined && result.idleUntil > at && this.idleLogSource === source && stateDir() === directory
        && idleLogRevision(directory) === revision && lastScannedFiles() === files) {
        this.idleLogs.delete(key);
        while (this.idleLogs.size >= MAX_IDLE_LOGS) this.idleLogs.delete(this.idleLogs.keys().next().value!);
        this.idleLogs.set(key, { at, until: result.idleUntil });
      }
      return result.page as LogPage;
    });
  }
  privacy(request: PrivacyRequest): Promise<PrivacyResult> {
    return this.submit(request) as Promise<PrivacyResult>;
  }
  private submit(request: PageRequest | PrivacyRequest, filter?: FeedFilter): Promise<WorkResult> {
    const budgetMs = Math.min(this.runtime.timeoutMs ?? 60_000, privacyWorkTimeoutMs());
    if (this.stopped) {
      observePrivacyWorkerJob(budgetMs).emit("settled", "worker-shutdown");
      return Promise.reject(unavailable("worker-shutdown"));
    }
    if (this.jobs.size >= 16) {
      observePrivacyWorkerJob(budgetMs).emit("settled", "worker-queue-full");
      return Promise.reject(unavailable("worker-queue-full"));
    }
    return withViewerOperation(filter ? "links.task-export" : request.kind === "curation-undo" ? "memory.import.curation" : "memory.privacy.worker", () => performanceSpans.wait("privacy.worker", () => new Promise<WorkResult>((resolve, reject) => {
      let complete!: () => void;
      const completed = new Promise<void>(done => { complete = done; });
      const diagnostic = observePrivacyWorkerJob(budgetMs);
      const signal = currentOperationLease()?.abort.signal;
      const cancelled = () => diagnostic.emit("cancelled");
      const job: Job = { id: ++this.nextId, observation: diagnostic, settled: false, finish: (error, result) => {
        if (job.settled) return;
        job.settled = true; job.phaseDone?.(); clearTimeout(timer); this.jobs.delete(job);
        signal?.removeEventListener("abort", cancelled);
        const failure = error instanceof RoleMemoryRefusal && (error.code === "CURATE_LIVE" || error.code === "CURATE_INVALID")
          ? error.code : error ? privacyFailureOf(error) : undefined;
        diagnostic.emit(failure === "worker-timeout" ? "timeout" : "settled", failure);
        if (error) reject(error); else resolve(result!);
        complete();
      } };
      const timer = setTimeout(() => {
        job.finish(unavailable("worker-timeout"));
        if (this.active === job && this.resident) this.retire(this.resident);
      }, budgetMs);
      signal?.addEventListener("abort", cancelled, { once: true });
      if (signal?.aborted) cancelled();
      this.jobs.add(job);
      this.tail = this.tail.then(async () => {
        if (job.settled) return;
        try {
          await this.waitForRetirement();
          if (job.settled) return;
          if (this.stopped) throw unavailable("worker-shutdown");
          this.active = job;
          const worker = this.resident ?? this.start();
          clearTimeout(this.idle);
          const files = filter ? lastScannedFiles() : worker.files;
          let observation: FeedFiles | undefined;
          if (worker.files !== files) {
            const projected: FeedFiles[number][] = [];
            let inspected = 0;
            for (const file of files ?? []) {
              const { path, conversationId, pendingQuestion, waitingInput } = file;
              // A member with no pending decision cannot resurface an expired
              // done task. Carry only observations the eligibility predicate uses.
              if (pendingQuestion || waitingInput) projected.push({ path, conversationId, pendingQuestion, waitingInput });
              if (++inspected % 128 === 0) await new Promise<void>(done => setImmediate(done));
              if (job.settled) return;
            }
            observation = projected.sort((a, b) => a.path.localeCompare(b.path) || (a.conversationId ?? "").localeCompare(b.conversationId ?? ""));
          }
          const wire = filter ? { ...request, now: filter.now ?? Date.now(), filter: {
            self: filter.self, skipPrefix: filter.skipPrefix, peerTaskWireVersion: filter.peerTaskWireVersion,
            includeBoard: filter.includeBoard, includePrototypeReview: filter.includePrototypeReview,
            filePath: filter.filePath, projects: [...filter.projects].sort(),
          }, ...(observation ? { files: observation } : {}) } : request;
          const encoded = JSON.stringify({ id: job.id, correlation: diagnostic.correlation, request: wire });
          if (!filter && Buffer.byteLength(encoded) > 2 * 1024 * 1024) throw unavailable("worker-input-too-large");
          leasedHelperInput(worker.child).write(`${encoded}\n`);
          diagnostic.emit("dispatched");
          worker.files = files;
          await completed;
          await this.waitForRetirement();
          if (this.resident === worker) {
            worker.served += 1;
            const before = worker.rssBefore, after = worker.rssBytes;
            worker.rssBefore = after;
            if (before !== undefined && after !== undefined && after - before >= (this.runtime.memoryStepBytes ?? MEMORY_STEP_BYTES)) {
              console.warn(`[task-page-worker] memory step ${JSON.stringify({ kind: filter ? `page-${request.kind}` : request.kind, addedBytes: after - before, rssBytes: after, served: worker.served })}`);
            }
            // Between two jobs: this one is answered and the next has not been
            // written to the worker. A job already queued waits for this
            // process to close and then starts a fresh one.
            const env = this.runtime.env ? {
              [RESIDENT_WORKER_MIN_AGE_ENV]: process.env[RESIDENT_WORKER_MIN_AGE_ENV],
              [RESIDENT_WORKER_RSS_LIMIT_ENV]: process.env[RESIDENT_WORKER_RSS_LIMIT_ENV],
              ...this.runtime.env,
            } : process.env;
            if (worker.rssBytes !== undefined && residentWorkerOverLimit("task-page-worker", { defaultLimitBytes: TASK_PAGE_WORKER_RSS_LIMIT_BYTES,
              served: worker.served, rssBytes: worker.rssBytes, pid: worker.child.pid, ageMs: performance.now() - worker.startedAt, env })) {
              this.memoryRetirements += 1;
              this.retire(worker);
            } else {
              // Keep the page cache through the failing peer's five-minute wait.
              this.idle = setTimeout(() => this.retire(worker), 10 * 60_000);
              this.idle.unref();
            }
          }
        } catch (error) {
          job.finish(unavailable(privacyFailureOf(error)));
          if (this.resident) this.retire(this.resident);
        } finally { this.active = null; }
      });
    })));
  }

  private start(): Resident {
    const cwd = this.runtime.cwd ?? process.cwd();
    const launch = this.runtime.launch ?? taskPageWorkerLaunch(cwd);
    const directory = this.runtime.env?.LLV_STATE_DIR ?? stateDir();
    const child = spawnLeasedHelper("task-export", { command: launch.executable, args: [launch.workerPath], cwd,
      env: { ...process.env, ...this.runtime.env, LLV_STATE_DIR: directory } }, directory, { input: true, stdout: "pipe", stderr: "ignore", followRelease: false });
    const worker: Resident = { child, buffer: "", closed: new Promise(resolve => child.once("close", () => resolve())), startedAt: performance.now(), served: 0 };
    this.resident = worker; this.starts += 1;
    const fail = (failure: PrivacyFailure) => { if (this.resident === worker) { this.active?.finish(unavailable(failure)); this.retire(worker); } };
    child.once("error", () => fail("worker-io")); child.once("close", () => fail("worker-exited"));
    leasedHelperInput(child).on("error", () => fail("worker-io"));
    child.stdout!.on("error", () => fail("worker-io")); child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (this.resident !== worker) return;
      worker.buffer += chunk;
      if (Buffer.byteLength(worker.buffer) > 2 * 1024 * 1024) { fail("worker-invalid-reply"); return; }
      let end: number;
      while ((end = worker.buffer.indexOf("\n")) >= 0) {
        const line = worker.buffer.slice(0, end); worker.buffer = worker.buffer.slice(end + 1);
        try {
          let frame;
          try { frame = JSON.parse(line); }
          catch { throw unavailable("worker-invalid-reply"); }
          if (!frame || typeof frame !== "object") throw unavailable("worker-invalid-reply");
          const job = this.active;
          if (!job || job.settled || job.id !== frame.id) throw unavailable("worker-invalid-reply");
          // The acknowledgement carries the size before the job, the reply the size after it.
          if (typeof frame.rssBytes === "number") { if (frame.phase === "started") worker.rssBefore = frame.rssBytes; else worker.rssBytes = frame.rssBytes; }
          // Older fixtures/retained worker replies may lack an acknowledgement;
          // their execution duration stays explicitly unknown. A supplied token
          // must agree with this exact job before any phase/result is consumed.
          if (frame.correlation !== undefined && (frame.correlation?.requestId !== job.observation.correlation.requestId
            || frame.correlation?.jobId !== job.observation.correlation.jobId)) throw unavailable("worker-invalid-reply");
          if (frame.phase === "started") {
            if (!frame.correlation) throw unavailable("worker-invalid-reply");
            job.observation.emit("started"); continue;
          }
          if (frame.phase === "compile" || frame.phase === "match") {
            job.phaseDone?.();
            const phase = frame.phase as "compile" | "match";
            job.observation.emit(phase);
            this.runtime.onPhase?.(phase);
            void withViewerOperation(`memory.privacy.${phase}`, () => performanceSpans.wait(`privacy.${phase}`, () => new Promise<void>(done => { job.phaseDone = done; })));
            continue;
          }
          if (frame.curationRefusal === "CURATE_LIVE" || frame.curationRefusal === "CURATE_INVALID") {
            job.finish(new RoleMemoryRefusal(frame.curationRefusal, frame.curationRefusal === "CURATE_LIVE" ? "only a completed curator pass can be undone" : "pass version is unavailable")); continue;
          }
          if (frame.error) throw unavailable(privacyFailureCode(frame.failure) ?? "worker-unavailable");
          if (!frame.result || !(frame.result.page || Object.hasOwn(frame.result, "value") && typeof frame.result.privacyRevision === "string")) throw unavailable("worker-invalid-reply");
          // A privacy answer holds only for the lessons it was checked against; a page carries none.
          if (!frame.result.page && storedLessonRevision() !== frame.result.privacyRevision) throw unavailable("store-changed");
          if (frame.result.page) { this.builds = frame.result.builds; this.lastCpu = frame.result.cpu; }
          job.finish(undefined, frame.result);
        } catch (error) { fail(privacyFailureOf(error, "worker-invalid-reply")); return; }
      }
    });
    unrefLeasedHelper(child);
    return worker;
  }
  private retire(worker: Resident) {
    if (this.resident !== worker) return;
    this.resident = null; clearTimeout(this.idle);
    worker.child.stdin?.end(); // lease guardian ends the owned group, including a blocked filter
    const closed = worker.closed;
    this.closing = closed;
    void closed.then(() => { if (this.closing === closed) this.closing = null; });
  }
  private waitForRetirement(): Promise<void> | undefined {
    const closing = this.closing;
    if (!closing) return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(unavailable("worker-retirement-timeout")), 5_000);
      void closing.then(() => { clearTimeout(timer); resolve(); });
    });
  }
  /** Resolves only after the retired guardian has closed. The guardian ends
      the worker's process group (TERM, then KILL) before it exits, so this
      wait is bounded by that guardian. A caller that stopped waiting earlier
      would leave both running, and escalating to SIGKILL on the guardian
      would orphan the worker's group (see endLeasedHelper).
      Shutdown is final. A job submitted while it waits would otherwise start
      a new process once the retired one closed, and the pool that drops this
      instance afterwards would never stop that process. */
  async shutdown() {
    this.stopped = true;
    for (const job of this.jobs) job.finish(unavailable("worker-shutdown"));
    if (this.resident) this.retire(this.resident);
    await this.closing; await this.tail;
    this.idleLogs.clear();
    this.idleLogSource = undefined;
  }
}
const pool = sharedLinkState("taskPages.worker", () => ({ directory: "", worker: null as TaskPageWorker | null }));
async function sharedWorker(): Promise<TaskPageWorker> {
  const directory = stateDir();
  if (pool.directory !== directory) {
    await pool.worker?.shutdown();
    if (pool.directory !== directory) { pool.directory = directory; pool.worker = new TaskPageWorker({ env: { LLV_STATE_DIR: directory } }); }
  }
  return pool.worker!;
}
async function page(request: PageRequest, filter: FeedFilter): Promise<LogPage | ScanPage> {
  const result = await (await sharedWorker()).build(request, filter);
  if (request.kind === "scan") Object.defineProperty(result.page, "at", { value: [result.startRevision] });
  return result.page;
}
export async function readScanPageInWorker(after: string, filter: FeedFilter): Promise<ScanPage & { at: Position }> { return await page({ kind: "scan", after }, filter) as ScanPage & { at: Position }; }
export function readLogPageInWorker(after: Position, filter: FeedFilter): LogPage | Promise<LogPage> {
  const directory = stateDir();
  if (pool.directory === directory && pool.worker) return pool.worker.readLog(after, filter, directory);
  return sharedWorker().then(worker => worker.readLog(after, filter, directory));
}
export async function shutdownTaskPageWorker() { await pool.worker?.shutdown(); pool.worker = null; pool.directory = ""; }

export function taskPageWorkerDiagnostics() { return { builds: pool.worker?.builds ?? 0, cpu: pool.worker?.lastCpu ?? null, privacy: privacyWorkerObservations() }; }

export async function runPrivacyWork(request: PrivacyRequest): Promise<PrivacyResult> {
  // A missing collection is an affirmative empty revision. Reading this
  // scalar still refuses an unreadable store and observes later creation.
  const revision = storedLessonRevision();
  if (request.kind === "filter" && revision === "") return { privacyRevision: revision, value: request.value };
  return (await sharedWorker()).privacy(request);
}
