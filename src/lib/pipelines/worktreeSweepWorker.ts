import { sweepMonotonicNow, sweepWallClock } from "../runtime/attemptTempDeadline";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { endLeasedHelper, leasedHelperInput, spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { statePath } from "@/lib/configDir";
import { endedByKernel } from "@/lib/maintenance/backgroundPriority";
import { diskBaseline } from "@/lib/maintenance/diskWorsening";
import { SWEEP_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import { backoffUntil, noteDiskObservation, recordPass, recordPassOpened, recordWaiting, type MaintenancePassKind, type PassResult, type PassWaiting } from "@/lib/maintenance/passLedger";
import { watchProcessMemory, type MemoryWatch } from "@/lib/maintenance/processUsage";
import { trackBackgroundWorker } from "@/lib/maintenance/workers";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import type { TempSweepReport } from "@/lib/tempSweep";
import type { DiskPressure } from "@/lib/state/diskPressure";
import type { MemoryReading } from "@/lib/state/memoryPressure";
import type { WorktreeSweepMode, WorktreeSweepReport } from "./worktreeSweep";
import type { ApprovedAttemptTempRequest, ApprovedAttemptTempReport } from "../runtime/attemptTempApproved";
import type { CleanerSweepRequest, CleanerSweepResult } from "../cleaner/diskSweep";
import { SweepMemoryCapExceeded, SweepTimeCapExceeded, SweepWalkDeferred } from "./sweepWalkAdmission";
import { claimSweepWorkerSlot } from "./sweepWorkerLease";

/** One worktree slice, or one whole temp sweep. */
export const WORKTREE_SWEEP_DEADLINE_MS = 45 * 60_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const DISK_PRESSURE_CACHE_TTL_MS = 30_000;
/** A memory reading older than this says nothing about now. */
const MEMORY_CACHE_TTL_MS = 60_000;
/** How long a walk, or a reading, waits for another holder of the helper slot. */
const SLOT_WAIT_MS = 30_000;
const SLOT_READING_WAIT_MS = 2_000;
const DISK_PRESSURE_REQUEST_TIMEOUT_MS = 10_000;
const ATTEMPT_TEMP_REQUEST_TIMEOUT_MS = 60_000;
export type SweepWorkerClock = { now: () => number; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
const sweepClock: SweepWorkerClock = { now: sweepMonotonicNow, setTimeout, clearTimeout };
export type SweepWorkerLaunch = { executable: string; entry: string; args?: string[] };
export function worktreeSweepWorkerLaunch(cwd = process.cwd()): SweepWorkerLaunch {
  const source = path.join(cwd, "src/lib/worktreeSweep.worker.ts");
  const bundle = path.join(cwd, ".next/server/worktree-sweep-worker.js");
  const container = "/usr/local/bin/bun-container";
  if (fs.existsSync(source) && fs.existsSync(container)) return { executable: container, entry: source };
  if (fs.existsSync(bundle)) return { executable: process.versions.bun ? process.execPath : process.env.LLV_BUN_EXECUTABLE || "bun", entry: bundle };
  return { executable: process.execPath, entry: source };
}

export type SweepRequest = { kind: "worktrees"; mode: WorktreeSweepMode }
  | { kind: "temp"; env: Pick<NodeJS.ProcessEnv, "LLV_TEMP_SWEEP" | "LLV_TEMP_SWEEP_MAX_AGE_HOURS" | "LLV_TEMP_STRAY_MAX_AGE_HOURS" | "LLV_TEMP_STRAY_KEEP"> }
  | { kind: "attempt-temp" }
  | { kind: "attempt-temp-approved"; approval: ApprovedAttemptTempRequest }
  | { kind: "maintenance" }
  | { kind: "disk-cleaner"; sweep: CleanerSweepRequest }
  | { kind: "disk-pressure" }
  | { kind: "disk-consumers" }
  | { kind: "memory" };
type SweepResult = WorktreeSweepReport | TempSweepReport | DiskPressure | CleanerSweepResult | ApprovedAttemptTempReport | Awaited<ReturnType<typeof import("../runtime/attemptTempProduction").runAttemptTempSweep>> | { checked: number; removed: number } | MemoryReading | null;
type Pending = { request: SweepRequest; resolve: (report: SweepResult) => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>; startedAt: number; finishPhase?: () => void; failure?: Error; memory?: MemoryWatch;
  label: string };
type Queued = { request: SweepRequest; start: () => void; cancel: (error: Error) => void };

const observation = (request: SweepRequest) => request.kind === "disk-pressure" || request.kind === "memory";
const jobOf: Partial<Record<SweepRequest["kind"], MaintenancePassKind>> = {
  worktrees: "worktrees", temp: "temp", "attempt-temp": "attempt-temp", "attempt-temp-approved": "attempt-temp",
  maintenance: "temporary-data", "disk-cleaner": "disk-cleaner",
};
function requestBound(kind: SweepRequest["kind"]): number {
  return kind === "disk-pressure" || kind === "memory" ? DISK_PRESSURE_REQUEST_TIMEOUT_MS
    : kind === "worktrees" || kind === "temp" ? WORKTREE_SWEEP_DEADLINE_MS : ATTEMPT_TEMP_REQUEST_TIMEOUT_MS;
}

export type SweepWorkerOptions = {
  memoryCapBytes?: number;
  memoryIntervalMs?: number;
  memorySample?: (pid: number) => Promise<number | null>;
  /** Where the helper is placed; production launches choose for themselves. */
  placement?: "auto" | "host" | "container" | "off";
};

function validDiskPressure(report: unknown): report is DiskPressure {
  const value = report as Partial<DiskPressure> | null;
  return !!value && typeof value.at === "string" && Number.isFinite(Date.parse(value.at))
    && Array.isArray(value.volumes) && Array.isArray(value.consumers);
}

/**
 * The one sweep worker. Every filesystem walk and volume reading of this Viewer
 * goes through a single leased child, one request at a time, in a maintenance
 * scope with a memory cap. A walk re-reads the volumes while it runs and sends
 * each reading as it goes, so a reading asked for during one is answered from
 * the newest; queued readings go ahead of queued walks. One helper process
 * exists per install: the slot stays locked while its child lives. The
 * child keeps directory observers between passes. No filesystem inspections,
 * registry snapshots or report writes run on the Viewer loop. The guardian
 * contains its Git/namespace children on owner loss or deadline.
 */
export class WorktreeSweepWorker {
  private child?: ChildProcess;
  private tracked?: ReturnType<typeof trackBackgroundWorker>;
  private jobs = new Map<SweepRequest["kind"], Promise<SweepResult>>();
  private queue: Queued[] = [];
  private active?: { request: SweepRequest; done: Promise<unknown> };
  private generation = 0;
  private diskPressureCache?: { report: DiskPressure; observedAt: number };
  private diskFlight?: Promise<DiskPressure>;
  private memoryCache?: { report: MemoryReading; observedAt: number };
  private pending?: Pending;
  private output = "";
  private replyBytes = 0;
  private recycleAfterReply = false;
  private closed: Promise<void> = Promise.resolve();
  /** The largest memory sample of the last finished request. */
  lastPeakRssBytes: number | null = null;
  /** Why the helper deferred the last request instead of running it. */
  lastDeferral: PassWaiting | null = null;
  /** How long the helper held the last finished request, without its queue wait. */
  lastWalkMs: number | null = null;

  constructor(private readonly launch = worktreeSweepWorkerLaunch(), private readonly timeoutMs = WORKTREE_SWEEP_DEADLINE_MS,
    private readonly clock: SweepWorkerClock = sweepClock, private readonly options: SweepWorkerOptions = {}) {}

  private cap() { return this.options.memoryCapBytes ?? SWEEP_RSS_CAP_BYTES; }

  /** Keep the slot until this guardian and its helper have closed. */
  private start(slot: NonNullable<Awaited<ReturnType<typeof claimSweepWorkerSlot>>>) {
    const cap = this.cap();
    const child = this.child = spawnLeasedHelper("worktree-sweep", {
      command: this.launch.executable, args: [this.launch.entry, ...(this.launch.args ?? [])], cwd: process.cwd(),
      // Read state already migrated by the serving Viewer. No startup authority.
      env: { ...process.env, LLV_STATE_OWNER: "tool" },
    }, undefined, { input: true, stdout: "pipe", stderr: "inherit", lifetimeLockFd: slot.fd,
      background: { memoryCapBytes: cap, placement: this.options.placement } });
    this.tracked = trackBackgroundWorker("disk-cleanup", child);
    this.output = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (!this.pending) { this.fail(new Error("worktree sweep worker answered without a request")); return; }
      this.replyBytes += Buffer.byteLength(chunk);
      if (this.replyBytes > MAX_REPLY_BYTES) { this.fail(new Error("worktree sweep worker reply exceeded its bound")); return; }
      this.output += chunk;
      while (this.output.includes("\n")) {
        if (!this.pending) { this.fail(new Error("worktree sweep worker answered without a request")); return; }
        const newline = this.output.indexOf("\n");
        try {
          const line = this.output.slice(0, newline);
          const response = JSON.parse(line);
          this.output = this.output.slice(newline + 1);
          if (response?.observation !== undefined) {
            if (!validDiskPressure(response.observation)) throw new Error("worktree sweep worker returned an invalid observation");
            // A long walk's readings are consumed as they arrive.
            this.replyBytes -= Buffer.byteLength(line) + 1;
            this.observed(response.observation);
            continue;
          }
          if (response?.phase !== undefined) {
            const phase = response.phase;
            if (this.pending.request.kind !== "worktrees" || !["discovery", "candidate", "accounting"].includes(phase))
              throw new Error("worktree sweep worker returned an invalid phase");
            this.pending.finishPhase?.();
            const label = `worktrees.${phase}` as "worktrees.discovery" | "worktrees.candidate" | "worktrees.accounting";
            withViewerOperation(label, () => new Promise<void>(resolve => { this.pending!.finishPhase = resolve; }));
            continue;
          }
          const report = response?.report;
          const kind = this.pending.request.kind;
          const deferred = response?.deferred === "busy" || response?.deferred === "memory" ? response.deferred as "busy" | "memory" : undefined;
          const valid = kind === "disk-consumers" ? report === null
            : kind === "disk-cleaner" ? report && Array.isArray(report.kept) && Number.isInteger(report.errors)
              && (report.next === null || typeof report.next === "string") && typeof report.more === "boolean"
            : kind === "attempt-temp" || kind === "attempt-temp-approved" || kind === "maintenance" ? report === null || report && Number.isInteger(report.checked) && Number.isInteger(report.removed)
            : kind === "memory" ? report === null || report && Number.isFinite(report.ram?.usedBytes) && Number.isFinite(report.swap?.usedBytes) && "tmp" in report
            : kind === "disk-pressure"
            ? report && typeof report.at === "string" && Number.isFinite(Date.parse(report.at))
              && Array.isArray(report.volumes) && Array.isArray(report.consumers)
            : (kind === "temp" && report === null) || (report && Array.isArray(report.removed) && Array.isArray(report.errors)
              && (kind === "worktrees" ? Array.isArray(report.kept)
                : report.kept && !Array.isArray(report.kept) && typeof report.kept === "object"));
          this.recycleAfterReply = response?.recycle === true;
          if (!response || response.error || (!valid && !deferred))
            throw new Error(response?.error || "worktree sweep worker returned an invalid report");
          if (this.pending.failure) return;
          const pending = this.pending;
          this.settle(pending);
          unrefLeasedHelper(child);
          this.lastDeferral = deferred ?? null;
          const walked = this.lastWalkMs ?? 0;
          if (deferred) {
            this.deferred(kind, deferred, walked).then(pending.resolve, pending.reject);
            continue;
          }
          if (kind === "disk-cleaner") (report as CleanerSweepResult).walkMs = walked;
          if (kind === "disk-pressure") this.observed(response.report as DiskPressure);
          else if (kind === "memory" && report) this.memoryCache = { report: report as MemoryReading, observedAt: Date.now() };
          pending.resolve(response.report);
        } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); return; }
      }
    });
    leasedHelperInput(child).on("error", error => this.fail(error));
    child.once("error", error => this.fail(error));
    this.closed = new Promise<void>(resolve => child.once("close", (code, signal) => {
      slot.release();
      if (this.child === child) this.child = undefined;
      const pending = this.pending;
      if (pending) {
        this.settle(pending);
        if (!pending.failure && process.platform === "win32" && code === 75) {
          this.lastDeferral = "busy";
          void this.deferred(pending.request.kind, "busy", 0).then(pending.resolve, pending.reject);
        } else {
          pending.reject(pending.failure ?? (endedByKernel(code, signal)
            ? new SweepMemoryCapExceeded(pending.label, pending.memory?.peak() ?? 0, cap, signal === "SIGKILL" ? "SIGKILL" : "exit-137")
            : new Error(`worktree sweep worker exited with ${code ?? signal}`)));
        }
      }
      resolve();
    }));
  }

  /** A reading from the helper, asked for or sent during a walk. */
  private observed(report: DiskPressure) {
    const observedAt = Date.parse(report.at);
    if (this.diskPressureCache && observedAt < this.diskPressureCache.observedAt) return;
    this.diskPressureCache = { report, observedAt };
    noteDiskObservation(diskBaseline(report));
  }

  /** What a request the helper did not run answers with. */
  private async deferred(kind: SweepRequest["kind"], reason: "busy" | "memory", walkMs: number): Promise<SweepResult> {
    if (kind === "attempt-temp" || kind === "maintenance" || kind === "disk-consumers" || kind === "memory") return null;
    if (kind === "disk-pressure") {
      const last = await this.lastDiskPressure();
      if (last) return last;
    }
    throw new SweepWalkDeferred(reason, walkMs);
  }

  /** Releases everything a finished request holds. */
  private settle(pending: Pending) {
    this.clock.clearTimeout(pending.timer);
    pending.memory?.stop();
    this.lastPeakRssBytes = pending.memory?.peak() ?? null;
    this.lastWalkMs = Math.max(0, this.clock.now() - pending.startedAt);
    pending.finishPhase?.();
    this.tracked?.job(null);
    if (this.pending === pending) this.pending = undefined;
  }

  private fail(error: Error) {
    if (this.pending) this.pending.failure ??= error;
    if (this.child) endLeasedHelper(this.child);
  }

  /** The newest disk reading this install has, from this process or its report. */
  private async lastDiskPressure(): Promise<DiskPressure | null> {
    if (this.diskPressureCache) return structuredClone(this.diskPressureCache.report);
    try {
      const report = JSON.parse(await fs.promises.readFile(statePath("disk-pressure-report.json"), "utf8")) as DiskPressure;
      return typeof report.at === "string" && Array.isArray(report.volumes) && Array.isArray(report.consumers) ? report : null;
    } catch { return null; }
  }

  private pump() {
    if (this.active || !this.queue.length) return;
    // A reading is short; it goes ahead of queued walks.
    const first = this.queue.findIndex(job => observation(job.request));
    const [job] = this.queue.splice(Math.max(0, first), 1);
    job!.start();
  }

  private enqueue(request: SweepRequest): Promise<SweepResult> {
    const generation = this.generation;
    const attempt = request.kind === "attempt-temp" || request.kind === "attempt-temp-approved" || request.kind === "disk-cleaner";
    const timeoutMs = Math.min(this.timeoutMs, requestBound(request.kind));
    const queuedAt = this.clock.now();
    const operation = attempt || request.kind === "temp" || request.kind === "maintenance" ? "temp.sweep"
      : observation(request) || request.kind === "disk-consumers" ? "resources.read" : "worktrees.sweep";
    const deadlineLabel = request.kind === "disk-cleaner" ? "disk cleaner slice" : attempt ? "attempt temp tick"
      : request.kind === "worktrees" ? "worktree sweep" : request.kind === "temp" ? "temp sweep"
        : request.kind === "memory" ? "memory reading" : request.kind === "disk-consumers" ? "disk consumer measurement"
          : request.kind === "maintenance" ? "temporary data pass" : "disk pressure refresh";
    const execute = async (): Promise<SweepResult> => {
      if (generation !== this.generation) throw new Error("worktree sweep worker stopped");
      let slot: Awaited<ReturnType<typeof claimSweepWorkerSlot>> = null;
      if (!this.child) {
        const wait = observation(request) ? Math.min(SLOT_READING_WAIT_MS, queuedAt + timeoutMs - this.clock.now())
          : Math.min(SLOT_WAIT_MS, timeoutMs - 5_000);
        slot = await claimSweepWorkerSlot(wait, () => generation !== this.generation);
        if (generation !== this.generation) { slot?.release(); throw new Error("worktree sweep worker stopped"); }
        if (!slot) {
          this.lastDeferral = "busy";
          this.lastWalkMs = 0;
          return this.deferred(request.kind, "busy", 0);
        }
      }
      // A reading's window includes its wait. A walk keeps its whole window for
      // its turn: one kind is queued once, and each walk ahead of it is capped.
      const startedAt = this.clock.now();
      const remaining = observation(request) ? queuedAt + timeoutMs - startedAt : timeoutMs;
      if (remaining <= 0) { slot?.release(); throw new SweepTimeCapExceeded(`${deadlineLabel} exceeded ${timeoutMs} ms`); }
      return new Promise<SweepResult>((resolve, reject) => {
        if (slot) try { this.start(slot); }
        catch (error) { slot.release(); throw error; }
        const child = this.child!;
        child.ref();
        for (const stream of child.stdio) (stream as unknown as { ref?: () => void } | null)?.ref?.();
        this.replyBytes = 0;
        this.recycleAfterReply = false;
        const timer = this.clock.setTimeout(() => this.fail(new SweepTimeCapExceeded(`${deadlineLabel} exceeded ${timeoutMs} ms`)), remaining);
        const cap = this.cap();
        const memory = child.pid === undefined ? undefined : watchProcessMemory(child.pid, cap,
          rss => this.fail(new SweepMemoryCapExceeded(deadlineLabel, rss, cap)),
          { intervalMs: this.options.memoryIntervalMs, sample: this.options.memorySample });
        this.pending = { request, resolve, reject, timer, startedAt, memory, label: deadlineLabel };
        this.tracked?.job(jobOf[request.kind] ?? null);
        // The helper's monotonic clock starts at zero: send the wall-clock deadline.
        leasedHelperInput(child).write(JSON.stringify({ ...request, deadlineAt: sweepWallClock.now() + remaining }) + "\n");
      });
    };
    return withViewerOperation(operation, () => new Promise<SweepResult>((resolve, reject) => {
      this.queue.push({ request, cancel: reject, start: () => {
        const done = Promise.resolve().then(execute);
        // The slot frees once the request and any helper replacement finish.
        const settled = done.then(report => this.finish(request, report), async error => { await this.recycle(); throw error; });
        this.active = { request, done: settled };
        settled.then(resolve, reject);
        void settled.catch(() => {}).finally(() => { this.active = undefined; this.pump(); });
      } });
      this.pump();
    }));
  }

  private async recycle() {
    if (this.recycleAfterReply && this.child) {
      endLeasedHelper(this.child);
      await this.closed;
    }
  }

  private async finish(request: SweepRequest, report: SweepResult) {
    const attemptComplete = request.kind === "attempt-temp" && !!(report as { pass?: { ended?: unknown } } | null)?.pass?.ended;
    if ((this.recycleAfterReply || request.kind === "worktrees" && (report as WorktreeSweepReport | null)?.progress?.complete || attemptComplete) && this.child) {
      // Release observers and allocator high-water memory at the pass
      // boundary or RSS threshold. A continuation can resume its durable
      // cursor even if the helper has to rebuild its discovery projection.
      endLeasedHelper(this.child);
      await this.closed;
    }
    return report;
  }

  private request(request: SweepRequest): Promise<SweepResult> {
    // At most one job per kind; polls join rather than retaining an unbounded queue.
    const existing = this.jobs.get(request.kind);
    if (existing) return request.kind === "worktrees" || request.kind === "attempt-temp-approved" || request.kind === "disk-cleaner"
      ? Promise.reject(new Error(`${request.kind} sweep is already running`)) : existing;
    const job: Promise<SweepResult> = this.enqueue(request).finally(() => { if (this.jobs.get(request.kind) === job) this.jobs.delete(request.kind); });
    this.jobs.set(request.kind, job);
    return job;
  }

  /** Whether a walk holds the helper now. */
  private walking() { return !!this.active && !observation(this.active.request); }

  run(mode: WorktreeSweepMode): Promise<WorktreeSweepReport> {
    return this.request({ kind: "worktrees", mode }) as Promise<WorktreeSweepReport>;
  }
  temp(env: NodeJS.ProcessEnv = process.env): Promise<TempSweepReport | null> {
    return this.request({ kind: "temp", env: { LLV_TEMP_SWEEP: env.LLV_TEMP_SWEEP, LLV_TEMP_SWEEP_MAX_AGE_HOURS: env.LLV_TEMP_SWEEP_MAX_AGE_HOURS,
      LLV_TEMP_STRAY_MAX_AGE_HOURS: env.LLV_TEMP_STRAY_MAX_AGE_HOURS, LLV_TEMP_STRAY_KEEP: env.LLV_TEMP_STRAY_KEEP } }) as Promise<TempSweepReport | null>;
  }
  attemptTemp(): Promise<SweepResult> { return this.request({ kind: "attempt-temp" }); }
  approvedAttemptTemp(approval: ApprovedAttemptTempRequest): Promise<ApprovedAttemptTempReport> {
    return this.request({ kind: "attempt-temp-approved", approval }) as Promise<ApprovedAttemptTempReport>;
  }
  maintenance() { return this.request({ kind: "maintenance" }); }
  diskConsumers() { return this.request({ kind: "disk-consumers" }); }
  diskCleaner(sweep: CleanerSweepRequest): Promise<CleanerSweepResult> {
    return this.request({ kind: "disk-cleaner", sweep }) as Promise<CleanerSweepResult>;
  }
  diskPressure(): Promise<DiskPressure> {
    const cached = this.diskPressureCache;
    if (cached) {
      const age = Date.now() - cached.observedAt;
      if (age >= 0 && age < DISK_PRESSURE_CACHE_TTL_MS) return Promise.resolve(structuredClone(cached.report));
    }
    if (this.diskFlight) return this.diskFlight;
    const generation = this.generation, walking = this.walking();
    const read = async () => {
      // Behind a walk, the last reading answers, stamped with its own time.
      const last = walking ? await this.lastDiskPressure() : null;
      if (generation !== this.generation) throw new Error("worktree sweep worker stopped");
      return last ?? await (this.request({ kind: "disk-pressure" }) as Promise<DiskPressure>);
    };
    const flight: Promise<DiskPressure> = read().finally(() => { if (this.diskFlight === flight) this.diskFlight = undefined; });
    return this.diskFlight = flight;
  }

  /** RAM, swap and the machine's `/tmp`, from the same helper, which may enter
      the host namespace. Null while a walk holds it and no reading is recent. */
  memory(): Promise<MemoryReading | null> {
    if (this.walking()) {
      const cached = this.memoryCache;
      return Promise.resolve(cached && Date.now() - cached.observedAt < MEMORY_CACHE_TTL_MS ? structuredClone(cached.report) : null);
    }
    return this.request({ kind: "memory" }) as Promise<MemoryReading | null>;
  }

  async close() {
    this.generation++;
    const queued = this.queue.splice(0);
    for (const job of queued) job.cancel(new Error("worktree sweep worker stopped"));
    const active = this.active?.done;
    if (this.child) this.fail(new Error("worktree sweep worker stopped"));
    await Promise.all([this.closed, active?.catch(() => {})]);
  }
}

const shared = globalThis as typeof globalThis & {
  __delegatusWorktreeSweepWorker?: WorktreeSweepWorker;
  __delegatusWorktreePass?: { removed: number; errors: number; startedAt: number };
};
function worker() { return shared.__delegatusWorktreeSweepWorker ??= new WorktreeSweepWorker(); }

type Tally = Pick<PassResult, "removed" | "errors" | "deferred" | "termination"> & { observationErrors?: number };
/**
 * The scheduled sweeps. A job waiting out its back-off is not started; a pass
 * that removed nothing and failed, or was ended at a cap, starts the next
 * back-off. Deferrals (busy, memory) and a Viewer handing over its release say
 * nothing about the job and leave the record alone.
 */
export async function scheduledSweep<T>(kind: MaintenancePassKind, run: () => Promise<T>, ports: {
  /** The pass this reply finished, or null while it continues or did nothing. */
  tally: (report: T) => Tally | null;
  /** What a job waiting out its back-off answers with. */
  waiting: () => T;
  /** Why the helper deferred this request, when it did. */
  deferral?: () => PassWaiting | null;
  peak?: () => number | null;
  /** The time the worker held the request; the whole call otherwise. */
  walked?: () => number | null;
  now?: () => number;
  ownsRelease?: () => boolean;
}): Promise<T> {
  const now = ports.now ?? Date.now;
  if (backoffUntil(kind, now()) !== null) return ports.waiting();
  const startedAt = now();
  recordPassOpened(kind, new Date(startedAt).toISOString());
  const record = (tally: Tally, outcome: PassResult["outcome"], reason?: string) => {
    const peak = ports.peak?.() ?? null;
    // Surface incomplete observations without treating a safety hold as a
    // failed removal. The next page must still get its ordinary turn.
    const { observationErrors = 0, ...counts } = tally;
    recordPass(kind, { at: new Date(now()).toISOString(), outcome, ...counts,
      errors: counts.errors + observationErrors,
      durationMs: Math.round(ports.walked?.() ?? Math.max(0, now() - startedAt)),
      ...(peak === null ? {} : { peakRssBytes: peak }), ...(reason ? { reason: reason.slice(0, 300) } : {}) },
      { backoff: outcome !== "done" || tally.errors > 0 });
  };
  let report: T;
  try { report = await run(); }
  catch (error) {
    if (error instanceof SweepWalkDeferred) {
      if (error.reason !== "backoff") recordWaiting(kind, error.reason, new Date(now()).toISOString());
    } else if ((ports.ownsRelease ?? viewerReleaseOwnsTraffic)()
      && !(error instanceof Error && /already running|worker stopped/.test(error.message))) {
      if (error instanceof SweepMemoryCapExceeded) {
        record({ removed: 0, errors: 1, termination: error.termination }, error.termination === "rss" ? "memory-cap" : "failed", error.message);
      } else record({ removed: 0, errors: 1 }, error instanceof SweepTimeCapExceeded ? "time-cap" : "failed", error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
  const tally = ports.tally(report);
  if (tally) record(tally, "done");
  else {
    const reason = ports.deferral?.() ?? null;
    if (reason) recordWaiting(kind, reason, new Date(now()).toISOString());
  }
  return report;
}

const peak = () => worker().lastPeakRssBytes;
const walked = () => worker().lastWalkMs;
const deferral = () => worker().lastDeferral;
/** A sweep pass spans slices; its tally is complete when no further slice follows. */
export function worktreePassTally(report: WorktreeSweepReport): Tally | null {
  const pass = shared.__delegatusWorktreePass ??= { removed: 0, errors: 0, startedAt: Date.now() };
  const saved = report.progress?.pass;
  pass.removed = report.mode === "dry-run" ? 0
    : saved?.removedCount ?? (pass.removed + report.removed.length + (report.trimmed?.length ?? 0));
  pass.errors = saved?.errorCount ?? (pass.errors + report.errors.length);
  if (report.progress?.complete === false && (report.progress.visited > 0 || report.progress.paused)) return null;
  shared.__delegatusWorktreePass = undefined;
  return { removed: pass.removed, errors: pass.errors };
}

export function runWorktreeSweepOffThread(mode: WorktreeSweepMode) {
  return scheduledSweep("worktrees", () => worker().run(mode), { tally: worktreePassTally, peak, walked, deferral,
    waiting: () => { throw new SweepWalkDeferred("backoff"); } });
}
export function runTempSweepOffThread(env: NodeJS.ProcessEnv) {
  return scheduledSweep("temp", () => worker().temp(env), { peak, walked,
    tally: report => report && !report.paused ? { removed: report.mode === "dry-run" ? 0 : report.removed.length, errors: report.errors.length } : null,
    waiting: () => { throw new SweepWalkDeferred("backoff"); } });
}
export function runAttemptTempSweepOffThread() {
  return scheduledSweep("attempt-temp", () => worker().attemptTemp(), { peak, walked, deferral, tally: attemptTempTally, waiting: () => null });
}
export function attemptTempTally(report: SweepResult): Tally | null {
  if (!report) return null;
  const tick = report as { removed: number; mode?: string; errors?: number; observationErrors?: number; copies?: { removed: number; errors: number };
    unregistered?: { removed: number; finishedInterrupted: number } | null };
  return { removed: tick.mode === "dry-run" ? 0 : tick.removed + (tick.copies?.removed ?? 0) + (tick.unregistered?.removed ?? 0) + (tick.unregistered?.finishedInterrupted ?? 0),
    ...(tick.observationErrors ? { observationErrors: tick.observationErrors } : {}),
    errors: (tick.errors ?? 0) + (tick.copies?.errors ?? 0) };
}
export function runTemporaryDataMaintenanceOffThread() {
  return scheduledSweep("temporary-data", () => worker().maintenance(), { peak, walked, deferral, waiting: () => null,
    tally: report => {
      if (!report) return null;
      const tick = report as { removed: number; errors?: number; deferred?: number };
      return { removed: tick.removed, errors: tick.errors ?? 0, deferred: tick.deferred ?? 0 };
    } });
}
export function runDiskCleanerOffThread(sweep: CleanerSweepRequest) { return worker().diskCleaner(sweep); }
export function readDiskPressureOffThread() { return worker().diskPressure(); }
export function measureDiskConsumersOffThread() { return worker().diskConsumers(); }
export function readMemoryReadingOffThread() { return worker().memory(); }
export async function stopWorktreeSweepWorker() {
  const worker = shared.__delegatusWorktreeSweepWorker;
  shared.__delegatusWorktreeSweepWorker = undefined;
  await worker?.close();
}
