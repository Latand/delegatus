import { structuredHostsEnabled } from "@/lib/runtime/flags";
import { startupDiagnostic, startupDiagnosticsQuiet } from "@/lib/startupDiagnostics";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { OperationLease, withoutOperationLease } from "@/lib/operationLease";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { scheduleAutoMerge } from "@/lib/forge/autoMerge";
import { scheduleForgeSweep } from "@/lib/forge/sweep";
import { loadTasksForList } from "@/lib/tasks/store";
import { completedFileScan, lastScannedFiles, RetainedFileScanError } from "@/lib/scanner/scanCache";
import { isFileScanIncompleteError } from "@/lib/scanner/incompleteScan";
import { activeRestartGate } from "@/lib/selfUpdate/restartGate";
import type { FileEntry } from "@/lib/types";

import { PIPELINE_TICK_REQUEST_MS, registerPipelineTick } from "./controllerSignal";
import { PIPELINE_REMOTE_ACTIONS } from "./controllerCapabilities";
import { withoutControllerPipelineScope } from "./controllerScope";
import { procBackend } from "@/lib/proc";
import { tickPipelinesController } from "./controllerPass";
import { archiveSettledPipelines, loadPipelinesForList, pipelineReportDue, resumePipelineControllerUpgrade } from "./store";

export type FlowPipelineControllerPhase = "pipelines" | "scan" | "idle";
export type FlowPipelineControllerHeartbeatState =
  | "running"
  | "completed"
  | "timed-out"
  | "failed"
  | "blocked"
  | "idle";

export interface FlowPipelineControllerHeartbeat {
  schemaVersion: 1;
  controller: "flow-pipeline";
  cycle: number;
  pass: number;
  trigger: string;
  phase: FlowPipelineControllerPhase;
  state: FlowPipelineControllerHeartbeatState;
  phaseStartedAt: string;
  updatedAt: string;
  ageMs: number;
  deadlineMs: number;
}

interface TickResult {
  changed: boolean;
  readyWork?: boolean;
}

type TimeoutHandle = unknown;

export interface FlowPipelineControllerPorts {
  handoffHeld?: () => boolean;
  scan?: () => Promise<{ files: FileEntry[]; complete: boolean }>;
  tickPipelines: (entries: FileEntry[]) => Promise<TickResult>;
  now?: () => number;
  monotonicNow?: () => number;
  scheduleTimeout?: (callback: () => void, delayMs: number) => TimeoutHandle;
  clearTimeout?: (timer: TimeoutHandle) => void;
  publishHeartbeat?: (heartbeat: FlowPipelineControllerHeartbeat) => void;
  /** Fire-and-forget PR state refresh (#2059); it gates its own intervals. */
  sweepForgeLinks?: () => void;
  /** Fire-and-forget merge runner (#2187 §4.4); it paces its own reads. */
  sweepAutoMerge?: () => void;
  /** Fire-and-forget collection of finished cloud conversations
      (docs/design/cloud-stage-conversation.md); it paces its own reads. */
  sweepCloudTranscripts?: () => void;
  /** Fire-and-forget completion notices to spawn launchers
      (docs/design/spawn-completion-notice.md §3); one pass at a time. */
  sweepSpawnNotices?: () => void;
  sweepProviderRecovery?: () => void;
  log?: (message: string, error?: unknown) => void;
}

export interface FlowPipelineControllerOptions {
  phaseDeadlineMs?: number;
  maxPasses?: number;
  requestDeadlineMs?: number;
}

interface ActivePhase<T = unknown> {
  startedAt: number;
  promise: Promise<T>;
}

type PhaseOutcome<T> =
  | { state: "completed"; value: T }
  | { state: "timed-out" | "blocked" }
  | { state: "failed"; error: unknown };

const DEFAULT_PHASE_DEADLINE_MS = 15_000;
const DEFAULT_MAX_PASSES = 8;
const ARCHIVE_SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
const OVERFLOW_WAKE_DELAY_MS = 25;
export const FLOW_PIPELINE_WATCHDOG_MS = 30_000;
const HEARTBEAT_FILE = "flow-pipeline-controller-heartbeat.json";

export function writeFlowPipelineControllerHeartbeat(
  heartbeat: FlowPipelineControllerHeartbeat,
  filename = statePath(HEARTBEAT_FILE),
): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  // No disk sync: the record names this live process, so a power loss that could
  // lose the write has already ended what it describes.
  writeJsonDurably(filename, { ...heartbeat, pid: process.pid,
    processIdentity: procBackend.processIdentity(process.pid), remoteActions: PIPELINE_REMOTE_ACTIONS }, { sync: false });
}

export async function controllerFileScan(): Promise<{ files: FileEntry[]; complete: boolean }> {
  try {
    const completed = await completedFileScan({ wait: false });
    return { files: completed.snapshot.files, complete: completed.snapshot.complete };
  } catch (error) {
    // A failed background generation leaves the last completed inventory
    // authoritative. completedFileScan has already paced/joined its retry.
    if (error instanceof RetainedFileScanError) {
      const files = lastScannedFiles();
      return { files: files ? structuredClone([...files]) : [], complete: files !== null };
    }
    if (!isFileScanIncompleteError(error)) throw error;
    return { files: [], complete: false };
  }
}

function productionPorts(): FlowPipelineControllerPorts {
  return {
    // Consume the latest completed generation immediately. The shared scan
    // cache starts stale revalidation in the background for the next pass.
    scan: controllerFileScan,
    tickPipelines: tickPipelinesController,
    sweepProviderRecovery: () => {
      void import("./providerRecovery").then(({ scheduleProviderRecovery }) => scheduleProviderRecovery())
        .catch(error => console.error("[pipelines] provider recovery sweep could not start", error));
    },
    handoffHeld: autoHandoffHeld,
    publishHeartbeat: writeFlowPipelineControllerHeartbeat,
    sweepForgeLinks: () => scheduleForgeSweep({ loadPipelines: loadPipelinesForList, loadTasks: loadTasksForList }),
    sweepAutoMerge: () => scheduleAutoMerge({ loadPipelines: loadPipelinesForList }),
    sweepCloudTranscripts: () => {
      void import("./cloudTranscriptCollector")
        .then(({ scheduleCloudTranscriptCollection }) => scheduleCloudTranscriptCollection({ loadPipelines: loadPipelinesForList }))
        .catch((error) => console.error("[cloud conversations] collection could not start", error));
    },
    /* Loaded on first use: the sweep reaches the delivery layer, which this
       module's own import graph has no business carrying. */
    sweepSpawnNotices: () => {
      void import("@/lib/spawnNotice/production")
        .then(({ scheduleSpawnNoticeSweep }) => scheduleSpawnNoticeSweep())
        .catch((error) => console.error("[spawn notice] sweep could not start", error));
    },
  };
}

function autoHandoffHeld(): boolean {
  return !!activeRestartGate(statePath("self-update", "auto-admission.json"));
}

export class FlowPipelineController {
  private running: Promise<void> | null = null;
  private trailingCycleRequested = false;
  private trailingTrigger = "signal";
  private scheduledFollowup: { timer: TimeoutHandle; trigger: string } | null = null;
  private cycle = 0;
  private lastArchiveSweepAt = 0;
  private readonly activePhases = new Map<Exclude<FlowPipelineControllerPhase, "idle">, ActivePhase>();
  private readonly ports: Required<FlowPipelineControllerPorts>;
  private readonly phaseDeadlineMs: number;
  private readonly maxPasses: number;
  private readonly requestDeadlineMs: number;
  private requestDeadline = 0;
  private incompleteScan: { startedAt: number; reportedAt: number; checks: number; reports: number } | null = null;

  constructor(ports: FlowPipelineControllerPorts, options: FlowPipelineControllerOptions = {}) {
    this.ports = {
      ...ports,
      scan: ports.scan ?? (async () => ({ files: [], complete: true })),
      handoffHeld: ports.handoffHeld ?? (() => false),
      now: ports.now ?? Date.now,
      monotonicNow: ports.monotonicNow ?? ports.now ?? (() => performance.now()),
      scheduleTimeout: ports.scheduleTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs)),
      clearTimeout: ports.clearTimeout ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)),
      publishHeartbeat: ports.publishHeartbeat ?? (() => undefined),
      sweepForgeLinks: ports.sweepForgeLinks ?? (() => undefined),
      sweepAutoMerge: ports.sweepAutoMerge ?? (() => undefined),
      sweepCloudTranscripts: ports.sweepCloudTranscripts ?? (() => undefined),
      sweepSpawnNotices: ports.sweepSpawnNotices ?? (() => undefined),
      sweepProviderRecovery: ports.sweepProviderRecovery ?? (() => undefined),
      log: ports.log ?? ((message, error) => {
        if (error === undefined) console.error(message);
        else console.error(message, error);
      }),
    };
    this.phaseDeadlineMs = options.phaseDeadlineMs ?? DEFAULT_PHASE_DEADLINE_MS;
    this.maxPasses = options.maxPasses ?? DEFAULT_MAX_PASSES;
    this.requestDeadlineMs = options.requestDeadlineMs ?? PIPELINE_TICK_REQUEST_MS;
  }

  tick(trigger = "signal"): Promise<void> {
    if (this.ports.handoffHeld()) return Promise.resolve();
    this.sweepProviderRecovery();
    if (this.running) {
      this.trailingCycleRequested = true;
      this.trailingTrigger = trigger;
      return this.running;
    }
    if (this.scheduledFollowup) {
      this.ports.clearTimeout(this.scheduledFollowup.timer);
      this.scheduledFollowup = null;
    }
    this.requestDeadline = this.ports.monotonicNow() + this.requestDeadlineMs;
    this.running = withoutOperationLease(() => withoutControllerPipelineScope(() => this.runRequestedCycles(trigger).finally(() => {
      // A failed generation settles immediately. Later work gets a fresh
      // request and cannot hold this generation's observers or error alive.
      const followupTrigger = this.trailingCycleRequested ? this.trailingTrigger : null;
      this.running = null;
      this.trailingCycleRequested = false;
      if (followupTrigger !== null) this.scheduleFollowup(followupTrigger);
    })));
    return this.running;
  }

  poll(): Promise<void> {
    if (this.running && !this.ports.handoffHeld()) this.sweepProviderRecovery();
    return this.running ?? this.tick("watchdog");
  }

  private sweepProviderRecovery(): void {
    try { this.ports.sweepProviderRecovery(); }
    catch (error) { this.ports.log("[pipelines] provider recovery sweep failed to start", error); }
  }

  recover(): Promise<void> {
    return this.tick("startup");
  }

  private async runRequestedCycles(initialTrigger: string): Promise<void> {
    let trigger = initialTrigger;
    // One initial cycle and one coalesced trailing cycle share one deadline.
    // Further wakes are retained by a paced dispatch with a fresh deadline.
    for (let cycles = 0; cycles < 2 && this.ports.monotonicNow() < this.requestDeadline; cycles++) {
      this.trailingCycleRequested = false;
      await this.runCycle(trigger);
      await Promise.resolve(); // Include wakes queued by the idle publication.
      if (!this.trailingCycleRequested) break;
      trigger = this.trailingTrigger;
    }
  }

  private scheduleFollowup(trigger: string): void {
    if (this.scheduledFollowup) {
      this.scheduledFollowup.trigger = trigger;
      return;
    }
    const followup = { timer: undefined as unknown as TimeoutHandle, trigger };
    followup.timer = this.ports.scheduleTimeout(() => {
      if (this.scheduledFollowup !== followup) return;
      this.scheduledFollowup = null;
      void this.tick(followup.trigger).catch((error) => {
        this.ports.log("[flow pipeline controller] retained follow-up tick failed", error);
      });
    }, OVERFLOW_WAKE_DELAY_MS);
    this.scheduledFollowup = followup;
  }

  private async runCycle(trigger: string): Promise<void> {
    const cycle = ++this.cycle;
    let lastPass = 0;
    let entries: FileEntry[] = [];
    let scanFailure: { error: unknown } | undefined;
    for (let pass = 1; pass <= this.maxPasses; pass += 1) {
      if (this.ports.handoffHeld() || this.ports.monotonicNow() >= this.requestDeadline) return;
      lastPass = pass;
      const pipelineOutcome = await this.runPhase(
        "pipelines",
        cycle,
        pass,
        trigger,
        () => this.ports.tickPipelines(entries),
      );
      const scanOutcome = pass === 1
        ? await this.runPhase("scan", cycle, pass, trigger, this.ports.scan)
        : null;
      if (scanOutcome?.state === "failed") {
        // The catalog cannot feed scan-dependent work, but its failure must
        // not starve the independently paced sweeps below. Report it after
        // dispatching those sweeps so HTTP callers still receive a refusal.
        scanFailure = scanOutcome;
        break;
      }
      if (scanOutcome?.state === "completed" && scanOutcome.value.complete) {
        this.reportScanProgress(true);
        entries = scanOutcome.value.files;
      } else if (scanOutcome?.state === "completed") {
        this.reportScanProgress(false);
      }
      if (pipelineOutcome.state === "failed") throw pipelineOutcome.error;
      const changed = (pipelineOutcome.state === "completed" && (pipelineOutcome.value.changed || pipelineOutcome.value.readyWork))
        || (scanOutcome?.state === "completed" && scanOutcome.value.complete);
      if (!changed) break;
    }
    this.sweepSettledArchive();
    /* Off the critical path too, and under no pipeline lock: the sweep reads
       the records lease-free and writes only the forge cache. */
    try {
      this.ports.sweepForgeLinks();
    } catch (error) {
      this.ports.log("[flow pipeline controller] forge link sweep failed to start", error);
    }
    /* Beside it, the same way: `gh` runs with no lock held, and each result
       is written under the pipeline lock against a fresh read. */
    try {
      this.ports.sweepAutoMerge();
    } catch (error) {
      this.ports.log("[flow pipeline controller] merge runner failed to start", error);
    }
    /* Only attempts the pass above is done with; its own polling and failure
       counts never see these reads. */
    try {
      this.ports.sweepCloudTranscripts();
    } catch (error) {
      this.ports.log("[flow pipeline controller] cloud conversation sweep failed to start", error);
    }
    /* The runtime host signals this controller on every published
       `turn-ended`, which is the moment a spawned child's notice is owed. */
    try {
      this.ports.sweepSpawnNotices();
    } catch (error) {
      this.ports.log("[flow pipeline controller] spawn notice sweep failed to start", error);
    }
    if (scanFailure) throw scanFailure.error;
    const blocked = [...this.activePhases.entries()]
      .sort((left, right) => left[1].startedAt - right[1].startedAt)[0];
    if (blocked) {
      this.publish({
        cycle,
        pass: lastPass,
        trigger,
        phase: blocked[0],
        state: "blocked",
        startedAt: blocked[1].startedAt,
      });
    } else {
      this.publish({
        cycle,
        pass: lastPass,
        trigger,
        phase: "idle",
        state: "idle",
        startedAt: this.ports.now(),
      });
    }
  }

  idle(): boolean {
    return this.running === null && this.activePhases.size === 0;
  }

  private reportScanProgress(complete: boolean): void {
    // A quiet CLI has no announced episode to complete. Enabling diagnostics
    // later starts an episode on the next incomplete observation.
    if (startupDiagnosticsQuiet()) { this.incompleteScan = null; return; }
    const now = this.ports.monotonicNow();
    const held = this.incompleteScan;
    if (complete) {
      if (!held) return;
      this.incompleteScan = null;
      startupDiagnostic("info", `[flow pipeline controller] scan completed: ageMs=${Math.max(0, Math.round(now - held.startedAt))} incompleteChecks=${held.checks} suppressedCount=${held.checks - held.reports}`);
    } else if (!held) {
      this.incompleteScan = { startedAt: now, reportedAt: now, checks: 1, reports: 1 };
      startupDiagnostic("info", "[flow pipeline controller] still scanning: started ageMs=0 incompleteChecks=1 suppressedCount=0");
    } else {
      held.checks++;
      if (now - held.reportedAt < 60_000) return;
      held.reportedAt = now;
      held.reports++;
      startupDiagnostic("info", `[flow pipeline controller] still scanning: ageMs=${Math.max(0, Math.round(now - held.startedAt))} incompleteChecks=${held.checks} suppressedCount=${held.checks - held.reports}`);
    }
  }

  /** Hourly, off the cycle's critical path: move settled pipeline records to
      the cold archive so the hot registry stays small. */
  private sweepSettledArchive(): void {
    const now = this.ports.now();
    if (now - this.lastArchiveSweepAt < ARCHIVE_SWEEP_INTERVAL_MS) return;
    this.lastArchiveSweepAt = now;
    void archiveSettledPipelines(now).then((archived) => {
      if (archived > 0) this.ports.log(`[flow pipeline controller] archived ${archived} settled pipeline record(s)`);
    }).catch((error) => {
      this.ports.log("[flow pipeline controller] settled pipeline archive sweep failed", error);
    });
  }

  private async runPhase<T>(
    phase: Exclude<FlowPipelineControllerPhase, "idle">,
    cycle: number,
    pass: number,
    trigger: string,
    work: () => Promise<T>,
  ): Promise<PhaseOutcome<T>> {
    if (this.ports.monotonicNow() >= this.requestDeadline) return { state: "timed-out" };
    const active = this.activePhases.get(phase);
    if (active) {
      this.publish({ cycle, pass, trigger, phase, state: "blocked", startedAt: active.startedAt });
      return { state: "blocked" };
    }

    const startedAt = this.ports.now();
    this.publish({ cycle, pass, trigger, phase, state: "running", startedAt });
    const operationLease = phase === "pipelines" ? new OperationLease() : null;
    const promise = Promise.resolve().then(() => operationLease
      ? operationLease.run(() => withViewerOperation(`controller.${phase}`, work))
      : withViewerOperation(`controller.${phase}`, work));
    const lease: ActivePhase<T> = { startedAt, promise };
    this.activePhases.set(phase, lease);
    void promise.then(
      () => { if (this.activePhases.get(phase) === lease) this.activePhases.delete(phase); },
      () => { if (this.activePhases.get(phase) === lease) this.activePhases.delete(phase); },
    );

    let releaseDeadline = () => {};
    const deadline = new Promise<{ state: "timed-out" }>((resolve) => { releaseDeadline = () => {
      // Capture names before cancellation unwinds the open awaits. This line
      // is emitted even when a responsive event loop has no loop-gap report.
      if (operationLease) {
        this.ports.log(`[flow pipeline controller] ${phase} pending at deadline ${JSON.stringify(operationLease.snapshot())}`);
        if (this.activePhases.get(phase) === lease) this.activePhases.delete(phase);
      }
      resolve({ state: "timed-out" });
      operationLease?.expire();
    }; });
    const timer = this.ports.scheduleTimeout(releaseDeadline, Math.min(this.phaseDeadlineMs, Math.max(0, this.requestDeadline - this.ports.monotonicNow())));
    const outcome = await Promise.race<PhaseOutcome<T>>([
      promise.then(
        (value) => ({ state: "completed", value }),
        (error) => ({ state: "failed", error }),
      ),
      deadline,
    ]);
    this.ports.clearTimeout(timer);
    this.publish({ cycle, pass, trigger, phase, state: outcome.state, startedAt });
    if (outcome.state === "failed") {
      this.ports.log(`[flow pipeline controller] ${phase} phase failed`, outcome.error);
    } else if (outcome.state === "timed-out") {
      this.ports.log(`[flow pipeline controller] ${phase} phase exceeded its deadline`);
    }
    return outcome;
  }

  private publish(input: {
    cycle: number;
    pass: number;
    trigger: string;
    phase: FlowPipelineControllerPhase;
    state: FlowPipelineControllerHeartbeatState;
    startedAt: number;
  }): void {
    const updatedAt = this.ports.now();
    try {
      this.ports.publishHeartbeat({
        schemaVersion: 1,
        controller: "flow-pipeline",
        cycle: input.cycle,
        pass: input.pass,
        trigger: input.trigger,
        phase: input.phase,
        state: input.state,
        phaseStartedAt: new Date(input.startedAt).toISOString(),
        updatedAt: new Date(updatedAt).toISOString(),
        ageMs: Math.max(0, updatedAt - input.startedAt),
        deadlineMs: this.phaseDeadlineMs,
      });
    } catch (error) {
      this.ports.log("[flow pipeline controller] durable heartbeat publication failed", error);
    }
  }
}

interface FlowPipelineWatchdogHandle {
  unref?(): unknown;
}

interface FlowPipelineControllerRuntimePorts {
  registerTick: (tick: () => Promise<void>) => () => void;
  scheduleInterval: (callback: () => void, delayMs: number) => FlowPipelineWatchdogHandle;
  log: (message: string, error: unknown) => void;
}

interface FlowPipelineControllerRuntimeState {
  __llvFlowPipelineWatchdog?: FlowPipelineWatchdogHandle;
  __llvFlowPipelineUnregister?: () => void;
  __llvFlowPipelinePolling?: boolean;
}

export function startFlowPipelineControllerRuntime(
  controller: FlowPipelineController,
  state: FlowPipelineControllerRuntimeState,
  ports: FlowPipelineControllerRuntimePorts,
): void {
  state.__llvFlowPipelineUnregister?.();
  state.__llvFlowPipelineUnregister = ports.registerTick(() => controller.tick("signal"));
  if (!state.__llvFlowPipelineWatchdog) {
    state.__llvFlowPipelineWatchdog = ports.scheduleInterval(() => {
      // poll also admits independent terminal recovery while the ordinary
      // pass is retained. Keep just one error observer on that shared pass.
      const pending = controller.poll();
      if (state.__llvFlowPipelinePolling) return;
      state.__llvFlowPipelinePolling = true;
      void pending.catch((error) => {
        ports.log("[flow pipeline controller] watchdog reconciliation failed", error);
      }).finally(() => { state.__llvFlowPipelinePolling = false; });
    }, FLOW_PIPELINE_WATCHDOG_MS);
    state.__llvFlowPipelineWatchdog.unref?.();
  }
  void controller.recover().catch((error) => {
    ports.log("[flow pipeline controller] startup reconciliation failed", error);
  });
}

const controllerHost = globalThis as typeof globalThis & {
  __llvReportWatchdog?: ReturnType<typeof setInterval>;
  __llvFlowPipelineController?: FlowPipelineController;
  __llvFlowPipelineWatchdog?: ReturnType<typeof setInterval>;
  __llvFlowPipelineUnregister?: () => void;
  __llvFlowPipelinePolling?: boolean;
};

export function flowPipelineController(): FlowPipelineController {
  return controllerHost.__llvFlowPipelineController ??= new FlowPipelineController(productionPorts());
}

export function startFlowPipelineController(): void {
  // Only an indexed existence probe when idle. This also covers a Viewer
  // restart or a lost remote signal while the normal watchdog sleeps.
  if (!controllerHost.__llvReportWatchdog) {
    // When local structured hosts are disabled, their startup pass cannot
    // finish the Cloud import. The controller owns that upgrade instead.
    const upgrade = async () => {
      if (structuredHostsEnabled()) return resumePipelineControllerUpgrade();
      const { adoptCloudWorkers } = await import("@/lib/runtime/workerCustody");
      await adoptCloudWorkers(() => {});
    };
    const resume = () => void upgrade().catch(error => {
      console.error("[pipeline controller] queue upgrade deferred", error);
      setTimeout(resume, 30_000).unref();
    });
    setTimeout(resume, 0).unref();
    let checking = false;
    controllerHost.__llvReportWatchdog = setInterval(() => {
      if (checking) return;
      checking = true;
      void pipelineReportDue(Date.now()).then(due => due ? flowPipelineController().tick("report-due") : undefined)
        .catch(error => console.error("[pipeline controller] report poll failed", error))
        .finally(() => { checking = false; });
    }, 1_000);
    controllerHost.__llvReportWatchdog.unref();
  }
  startFlowPipelineControllerRuntime(
    flowPipelineController(),
    controllerHost,
    {
      registerTick: registerPipelineTick,
      scheduleInterval: (callback, delayMs) => setInterval(callback, delayMs),
      log: (message, error) => console.error(message, error),
    },
  );
}
