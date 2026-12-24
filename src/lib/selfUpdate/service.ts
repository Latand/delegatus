import { registerCleanerReleaseSweep, registerDiskPressureSweep } from "@/lib/state/diskPressureSweeps";
import type { CleanerSlice } from "@/lib/cleaner/diskJournal";
import { diskCleanerAllowed } from "@/lib/cleaner/diskState";
import { checkoutAdmission } from "./deploymentAdmission";
import { assertApprovedRevision, DeploymentRevisionRefused, isRevisionPrefix } from "@/lib/runtime/canonicalRevision";
import { resolveTrackedRevision } from "./git";
import { prepareLauncherCredentials, releaseLauncherCredentials } from "../../../bin/launcher-credentials.mjs";
import { cliRuntimeHostConfig } from "../../../bin/server-runtime.mjs";
/* The self-update service (#2007): one per web process, behind the Update
   surface's routes. It holds the update check, and either the checkout
   install's step runner or the managed install's deployment record, and it
   answers one Snapshot for both modes.

   What survives the web process being replaced (which is what a restart or a
   deployment does to it) is on disk under `<state>/self-update/`: the check
   and the last checkout update in `state.json`, the deployment in
   `managed.json`, the automatic policy and managed request intent in
   `auto.json`, and the launcher's own record. A fresh process reads them
   back, so the surface carries on where the previous one stopped. */
import { runtimeHostMatches } from "./pid";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { realExec } from "@/lib/workflows/provision";

import { cancelUntakenRequest, DIALOG_WRITER, readAuto, requestAutoRestart, restorePointer, writeAuto, type AutoState, type AutoView, type AutoWriter } from "./auto";
import { type RetentionInputs, type RetentionReport } from "./retention";
import { runRetentionPass } from "./retentionPass";
import { SweepWalkDeferred } from "@/lib/pipelines/sweepWalkAdmission";
import { activeDrain, DRAIN_NOTICE_MS, DRAIN_LEASE_MS, DRAIN_START_WINDOW_MS, releaseDrain, writeDrain } from "./drain";
import { GreenReader, type GreenVerdict } from "./green";
import { appendHistory, findAutoSwitchRequest, readHistory, storeAutoSwitchResponse } from "./history";
import { probeQuiet, quietDispatchVersion, quietStartEvidence, type QuietBlockers, type QuietPorts } from "./quiet";
import { ObservedWork } from "./workEvidence";
import type { ObservedReads } from "./workReads";
import { activeRestartGate, ownsRestartGate, beginRestartGate, endRestartGate, restartGateFile } from "./restartGate";
import { headOf, releaseDirFor } from "./release";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { memAvailableMb, releaseBuilt, updateFailureDetail } from "./steps";
import { isRuntimeHostTransportFailure } from "@/lib/runtime/client";

import type { RuntimeHostHealth } from "@/lib/runtime/client";
import type { ViewerDeploymentList, ViewerDeploymentReceipt, ViewerDeploymentRequest, ViewerDeploymentStatus } from "@/lib/runtime/contracts";

import { failedUpdateId, launchUpdateAgent, productionUpdateAgentPorts, updateAgentView, type UpdateAgentPorts, type UpdateAgentResult } from "./agentFallback";
import { applyCheck, initialCheck, type CheckSlice, type ManagedComparison, type ManagedServing } from "./checkState";
import { CheckError, ensureCommit, GREEN_SCAN_LIMIT, targetOnCurrentBranch, trackedUpdateHistory, updateRange, type CheckInput, type CheckOutcome } from "./git";
import { readLauncherRecord, launcherControlFile, type LauncherProcess, type LauncherRecord, type LauncherRole } from "./launcher";
import {
  DeploymentBusyError,
  managedActive,
  managedUpdateState,
  observeDeployment,
  observeMissing,
  managedIdempotencyKey,
  normalizeLegacyArtifactWait,
  readManagedRecord,
  requestManagedUpdate,
  writeManagedRecord,
  type ManagedRecord,
} from "./managed";
import { checkoutDeploymentByIdempotencyKey, checkoutDeployments, saveCheckoutDeployment } from "./deployments";
import { firstError, runGit } from "./git";
import { comparePackageVersions, manualInstallRoot, PackageRunner, packageRoot, packageVersion, registryRevision } from "./package";
import { installAction, launcherService, runInstallAction, type ServiceRecovery } from "./actions";
import { CheckoutWorkObserver, type WorkEvidence } from "./protectedWork";
import { ApplyController, writeAtomic } from "./apply";
import { rememberedStartIdentity } from "./pid";
import { LAUNCHER_RECORD_ENV, type ModeDecision } from "./mode";
import { ReleasePointer, type Release } from "./release";
import type { RunnerConfig } from "./steps";
import {
  CHECKOUT_STEPS,
  idleUpdate,
  MANAGED_STEPS,
  shortSha,
  stoppedProcess,
  UNKNOWN_REVISION,
  type Busy,
  type InstallAction,
  type ManagedUpdateSelection,
  type CheckoutStepName,
  type ProcessStatus,
  type ProcessView,
  type RefusalCode,
  type Revision,
  type Snapshot,
  type UpdateState,
} from "./types";

export interface RunnerPort {
  state: UpdateState;
  start(target: string, meta?: { short?: string; version?: string; trigger?: "operator" | "seat" | "auto" }): Promise<void>;
  retry(): Promise<void>;
  restore(saved: UpdateState): void;
  logPath(step: CheckoutStepName): string;
}

export interface ServiceDeps {
  now(): number;
  protectedWork?: WorkEvidence;
  env: Readonly<Record<string, string | undefined>>;
  /** `<state>/self-update`. */
  dir: string;
  remote: string;
  branch: string;
  pollMinutes: number;
  bun: string;
  mode(): Promise<ModeDecision>;
  install?: { action(decision: ModeDecision): InstallAction | null | Promise<InstallAction | null>; run(action: InstallAction, recovery?: ServiceRecovery): void; entry(record: LauncherRecord): string | null;
    /** The user service proven to run this launcher, or null. */
    unit?(record: LauncherRecord): string | null };
  check(input: CheckInput): Promise<CheckOutcome>;
  describe(repo: string, revision: string): Promise<Revision>;
  createRunner(config: RunnerConfig, publish: (release: Release, assertReady?: () => void | Promise<void>) => void | Promise<void>, onChange: () => void): RunnerPort;
  requestRestart(record: LauncherRecord, role: LauncherRole): string;
  /** The local copies of the state databases a release switch waits for.
      `take` rejects with a plain reason when one cannot be made. */
  stateCopies: { due(): boolean; take(): Promise<void> };
  processAlive(pid: number, startIdentity: string): boolean;
  /** The identity the runtime host reports for itself in its health answer,
      read for another PID. The launcher records bare start ticks and the host
      answers in the process backend's format, so the two are never compared
      as strings. */
  processIdentity(pid: number): string | null;
  hostHealth(): Promise<RuntimeHostHealth | null>;
  requestDeployment(body: ViewerDeploymentRequest): Promise<ViewerDeploymentReceipt>;
  readDeployment(deploymentId: string): Promise<ViewerDeploymentStatus | null>;
  /** One compact ledger head, including deployments admitted outside the dialog. */
  latestDeployments?(): Promise<ViewerDeploymentList>;
  /** Read-only idempotency lookup. Unlike replaying a request, this never
      admits a deployment when the key is absent. */
  findDeploymentByIdempotencyKey(idempotencyKey: string): Promise<ViewerDeploymentStatus | null>;
  releaseTarget(): { revision: string } | null;
  prepareCheckRepo(): Promise<string>;
  /** Fresh remote ancestry, including force-rewritten main. */
  targetOnBranch?(repo: string, target: string): Promise<boolean>;
  buildEnv(scratchRoot: string): Record<string, string>;
  web: { pid: number; port: number | null; startedAt: string; revision?: string | null };
  green?: Pick<GreenReader, "read"> & Partial<Pick<GreenReader, "readArtifact">>;
  updateAgent?: UpdateAgentPorts;
  quiet?: QuietPorts;
  /** The synchronous registry reads of an observational reading, from outside
      the request thread (#2594). Display only: a mutation reads `quiet`. */
  observedReads?(): Promise<ObservedReads>;
  requestPipelineTick?(): void;
  /** Wakes structured delivery when the drain ends: a held autonomous message
      for an idle host has no other event coming to move it. */
  kickDeliveryQueue?(): void | Promise<void>;
  updateProject?(): string;
  prune?(record: LauncherRecord, rollbackPointer: string | null): Promise<void>;
}

/** The client localizes the refusal code and can show the underlying CI verdict.
    The English error and machine detail are also available to API readers. */
export type ActionResult =
  | { ok: true; replaySnapshot?: Snapshot; optionalCheckFailures?: string[] }
  | { ok: false; status: number; code: RefusalCode | "auto-persistence-failed" | "auto-switch-superseded"; error: string; detail?: string; green?: GreenVerdict };
type DeploymentResult = ActionResult & { deliveryUncertain?: boolean };

export function refuse(status: number, code: RefusalCode | "auto-persistence-failed" | "auto-switch-superseded", error: string, detail?: string): ActionResult {
  return { ok: false, status, code, error, ...(detail ? { detail } : {}) };
}

function busy(state: Exclude<Busy, null>): ActionResult {
  return refuse(409, `busy-${state}`, `Busy: ${state}`);
}

function revisionRefusal(green: GreenVerdict): ActionResult {
  return { ok: false, status: 409, code: "deployment-refused", error: "The selected revision is not green", detail: green.state, green };
}

function restoreFile(file: string, bytes: Buffer | null): void {
  if (bytes === null) {
    rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.rollback`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, file);
}

const MODE_TTL_MS = 30_000;
const PENDING_RESTART_MS = 60_000;
const SAVE_DELAY_MS = 1_000;
const DEPLOYMENT_WATCH_MS = 1_000;
const UNDESCRIBABLE_HOLD_MS = 30_000;
const DEPLOY_BUSY_WAIT_MS = 1000;
const DEPLOY_ADMISSION_WAIT_MS = 10_000;
const LAUNCH_SETUP_WAIT_MS = 60_000;
const LAUNCH_SETUP_CLEANUP_WAIT_MS = 1_000;
/** An automatic update whose state copy failed asks for it again after this
    long: each attempt can write gigabytes. */
const STATE_COPY_RETRY_MS = 30 * 60_000;

export function launchSetupRefusal(launchId: string, quiet?: Pick<QuietPorts, "launchSetupPipeline">): string {
  const detail = `Stage launch setup is still settling (launch ${launchId}`;
  const next = "The Viewer was kept running. Retry the deploy after setup settles.";
  let pipeline;
  try { pipeline = quiet?.launchSetupPipeline?.(launchId); }
  catch {
    return `${detail}). ${next} Ask the Delegatus operator to verify the owner and cleanup for this launch ID.`;
  }
  const owner = pipeline ? `pipeline ${pipeline.id}${pipeline.stageId ? `, stage ${pipeline.stageId}` : ""}` : "spawn";
  const action = pipeline ? "Look up this launch ID in the pipeline's stage attempts" : "Check the original spawn result for this launch ID";
  return `${detail}, owned by ${owner}). ${action}. ${next} If it stays blocked, ask the Delegatus operator to verify cleanup for this launch ID.`;
}

type CheckoutBusyReceipt = { state: "busy"; deploymentId?: string; revision?: string;
  holder: { kind: "retention" | "restart" | "update"; role?: LauncherRole; requestId?: string; revision?: string };
  outcome: "not-executed"; nextAction: "retry-same-key"; waitBudgetMs: number };
type CheckoutGreenRefusal = { state: "refused"; revision: string; deploymentId?: never; code: "deploy_not_green";
  outcome: "not-executed"; evidence: "not-admitted"; nextAction: "retry-same-key"; retryable: true; green: GreenVerdict; error: string };
type CheckoutActionRequired = { state: "action-required"; action: Snapshot["action"]; error: string; code: "self-update-action-required" };
type CheckoutDeployResult = ViewerDeploymentReceipt | CheckoutBusyReceipt | CheckoutGreenRefusal | CheckoutActionRequired;

interface PendingManualRestart { role: LauncherRole; requestId: string; at: number; from: string | null; target: string }
interface Persisted { slice: CheckSlice; update: UpdateState | null; pendingRestart?: PendingManualRestart | null; autoPending?: AutoState["pending"]; autoRollbackPointer?: string | null; autoRollbackCaptured?: boolean }

class Changes {
  private readonly listeners = new Set<() => void>();
  on(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(): void {
    for (const listener of this.listeners) listener();
  }
}

class StaleApplyDispatch extends Error {}
class LaunchSetupApplyRefusal extends StaleApplyDispatch {
  constructor(readonly requestId: string, launchId: string, quiet?: QuietPorts) { super(launchSetupRefusal(launchId, quiet)); }
}

export class SelfUpdateService {
  readonly changes = new Changes();
  private readonly apply: ApplyController;
  private readonly disabledByAdmin: boolean;
  private recoverReadyApply: boolean;
  private managedAdmission: { clientKey: string; result: Promise<ActionResult> } | null = null;
  private deploying: Promise<unknown> | null = null;
  private slice: CheckSlice = initialCheck();
  private savedUpdate: UpdateState | null = null;
  private checking: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private retaining = false;
  /** A rollback pointer a deferred retention pass still has to protect. */
  private heldRetentionRollback: string | null = null;
  private stopPressureSweep?: () => void;
  private stopCleanerSweep?: () => void;
  private retentionChecking = false;
  private retentionAbort: AbortController | null = null;
  private runner: RunnerPort | null = null;
  private runnerRecord: string | null = null;
  private managed: ManagedRecord | null;
  private managedNeedsSave = false;
  private observedManaged: ManagedRecord | null = null;
  private managedRefresh: Promise<void> | null = null;
  private ledgerReadAt = -Infinity;
  private comparisonEpoch = 0;
  private servingIdentity: string | null = null;
  private recheckPending = false;
  private comparisonRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private decision: { value: ModeDecision; at: number } | null = null;
  private pendingRestart: PendingManualRestart | null = null;
  private readonly described = new Map<string, Revision>();
  private readonly undescribable = new Map<string, number>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private deploymentWatch: ReturnType<typeof setInterval> | null = null;
  private auto: AutoState;
  private autoSwitchSequence = 0;
  private committedAutoSwitchSequence = 0;
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private autoRunning = false;
  /** The open turns and stages the admission that filed a relaunch request saw. */
  private admittedWork: { gateId: string; ids: Set<string> } | null = null;
  private autoBlockers: QuietBlockers | null = null;
  private stateCopy: Promise<void> | null = null;
  private stateCopyFailure: { at: number; reason: string } | null = null;
  private readonly greenReader: NonNullable<ServiceDeps["green"]>;
  private readonly protectedWork?: CheckoutWorkObserver;
  private observedWork: ObservedWork | null = null;

  constructor(private readonly deps: ServiceDeps) {
    this.disabledByAdmin = (deps.env.DELEGATUS_DISABLE_SELF_UPDATE ?? deps.env.LLV_DISABLE_SELF_UPDATE) === "1";
    this.protectedWork = deps.protectedWork && new CheckoutWorkObserver(deps.dir, deps.protectedWork, deps.now);
    this.apply = new ApplyController(deps.dir, this.protectedWork && ((id, mode) => this.protectedWork!.capture(id, mode)), deps.now);
    this.recoverReadyApply = this.apply.current?.state === "ready";
    this.auto = readAuto(join(deps.dir, "auto.json"));
    this.greenReader = deps.green ?? new GreenReader();
    const persisted = this.readPersisted();
    if (persisted) {
      this.slice = persisted.slice;
      this.savedUpdate = persisted.update;
      this.pendingRestart = persisted.pendingRestart ?? null;
      this.auto = { ...this.auto, pending: persisted.autoPending ?? null, rollbackPointer: persisted.autoRollbackPointer ?? null, rollbackCaptured: persisted.autoRollbackCaptured === true };
      /* A check the previous process was running when it went away. */
      if (this.slice.check.state === "checking") this.slice = { ...this.slice, check: { ...this.slice.check, state: "idle" } };
    }
    this.managed = readManagedRecord(this.managedFile);
    if (managedActive(this.managed)) this.watchDeployment();
  }

  /* A deployment is followed whether or not anyone has the surface open, so
     a failure is placed at the step that was running when it happened. */
  private watchDeployment(): void {
    if (this.deploymentWatch) return;
    this.deploymentWatch = setInterval(() => {
      if (!managedActive(this.managed)) {
        if (this.deploymentWatch) clearInterval(this.deploymentWatch);
        this.deploymentWatch = null;
        return;
      }
      void this.refreshManaged();
    }, DEPLOYMENT_WATCH_MS);
    this.deploymentWatch.unref?.();
  }

  /** The installation policy overrides the saved preference without rewriting it. */
  private get autoEnabled(): boolean { return !this.disabledByAdmin && this.auto.enabled; }

  private get stateFile(): string { return join(this.deps.dir, "state.json"); }
  private get managedFile(): string { return join(this.deps.dir, "managed.json"); }
  private get autoFile(): string { return join(this.deps.dir, "auto.json"); }
  private get historyFile(): string { return join(this.deps.dir, "history.jsonl"); }

  /** Host acceptance remains authoritative when the local receipt cannot be
      written. The durable automatic intent keeps its key for cold lookup. */
  private saveManaged(): void {
    if (!this.managed) return;
    this.managedNeedsSave = true;
    try {
      writeManagedRecord(this.managedFile, this.managed);
      this.managedNeedsSave = false;
    } catch (error) {
      console.error("[self-update] deployment receipt persistence failed", error instanceof Error ? error.name : "unknown");
    }
    const pending = this.auto.managedPending;
    if (this.managed.trigger === "auto" && pending
      && this.managed.idempotencyKey === managedIdempotencyKey(pending.target.sha, pending.clientKey)
      && pending.deploymentId !== this.managed.deploymentId) {
      this.auto = { ...this.auto, managedPending: { ...pending, deploymentId: this.managed.deploymentId } };
      this.saveAuto();
    }
  }

  private saveAuto(): void { writeAuto(this.autoFile, this.auto); this.persistNow(); this.changes.emit(); }

  /** Called only by the release-owning web process after its fence is active. */
  startAuto(): void {
    this.protectedWork?.start();
    this.stopPressureSweep ??= registerDiskPressureSweep("releases", () => { void this.retentionTick(); });
    this.stopCleanerSweep ??= registerCleanerReleaseSweep(id => this.retainForCleaner(id));
    if (this.autoTimer) return;
    // Restore durable custody before startup hands pending stages or seats to
    // their controllers, even when future automatic updates are switched off.
    if (!this.disabledByAdmin || this.hasAutoCustody()) this.refreshDrain();
    if (this.autoEnabled) this.ensureChecked();
    const checkCodex = () => {
      if (!this.stopped) void import("@/lib/codexUpdate/controller").then(({ codexUpdateTick }) => codexUpdateTick())
        .catch(() => console.error("[codex update] scheduler failed"));
    };
    this.autoTimer = setInterval(() => { void this.autoTick().then(() => this.retentionTick()); checkCodex(); }, 60_000);
    this.autoTimer.unref?.();
    void this.autoTick().then(() => this.retentionTick());
    checkCodex();
  }

  /** Owner-only startup and cadence work, independent of automatic updates.
   * The persisted report clock survives Viewer replacement. */
  async retentionTick(): Promise<void> {
    if (this.stopped || this.retaining || this.retentionChecking || this.autoRunning) return;
    this.retentionChecking = true;
    try {
      try {
        const at = Date.parse(JSON.parse(readFileSync(join(this.deps.dir, "retention.json"), "utf8")).at);
        const elapsed = this.deps.now() - at;
        if (elapsed >= 0 && elapsed < 60_000) return;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[self-update] invalid retention clock"); }
      const decision = await this.deps.mode();
      if (this.stopped || !decision.record || !["checkout", "package"].includes(decision.mode)) return;
      await this.retain(decision.record);
    } catch (error) { console.error("[self-update] retention tick failed", error instanceof Error ? error.message : String(error)); }
    finally { this.retentionChecking = false; }
  }

  /** The one switch of automatic updates: the Update dialog and the
      `auto_updates` MCP tool both reach it through `POST /api/self-update/auto`.
      Each write is recorded with its writer, on the setting and in the
      history the dialog shows. */
  async setAuto(enabled: boolean, writer: AutoWriter = DIALOG_WRITER, requestId?: string): Promise<ActionResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    const sequence = ++this.autoSwitchSequence;
    const receiptId = requestId ? createHash("sha256").update(requestId).digest("hex") : undefined;
    if (receiptId) {
      const previous = findAutoSwitchRequest(this.historyFile, receiptId);
      if (previous) {
        const replaySnapshot = previous.response && typeof previous.response === "object" ? previous.response as Snapshot : undefined;
        return { ok: true, ...(replaySnapshot ? { replaySnapshot } : {}) };
      }
    }
    // A prior snapshot may have cached a different launcher generation.
    if (enabled) this.decision = null;
    const decision = await this.decide();
    const availability = (await this.autoAvailability(decision));
    if (enabled && availability !== "available") return refuse(409, "auto-unavailable", `Automatic updates unavailable: ${availability}`);
    const at = new Date(this.deps.now()).toISOString();
    const previousAuto = this.auto;
    const requestedAuto = { ...previousAuto, enabled, changedAt: at, changedBy: writer, off: enabled ? null : previousAuto.off, quietSince: null };
    let replaySnapshot: Snapshot;
    try {
      // Snapshot construction can refresh deployment state and settle an
      // automatic rollback. Prepare first; the commit below overlays this
      // request on whatever controller state that work left current.
      replaySnapshot = await this.buildSnapshot(requestedAuto);
    } catch (error) {
      return refuse(500, "auto-persistence-failed", "Automatic update setting could not be recorded", error instanceof Error ? error.message : undefined);
    }
    let currentAuto: AutoState;
    let nextAuto: AutoState;
    do {
      currentAuto = this.auto;
      nextAuto = { ...currentAuto, enabled, changedAt: at, changedBy: writer, off: enabled ? null : currentAuto.off, quietSince: null };
      replaySnapshot.auto = await this.autoView(decision, replaySnapshot, nextAuto);
      // The view performs Git observations. Revalidate after its last await,
      // and retain any controller settlement that happened during that read.
      if (this.committedAutoSwitchSequence > sequence) {
        return refuse(409, "auto-switch-superseded", "A newer automatic update switch has already been applied");
      }
    } while (this.auto !== currentAuto);
    const autoBeforeCommit = currentAuto;
    replaySnapshot.meta.pollMinutes = nextAuto.enabled ? 15 : this.deps.pollMinutes;
    let previousAutoFile: Buffer | null;
    let previousHistoryFile: Buffer | null;
    try {
      previousAutoFile = existsSync(this.autoFile) ? readFileSync(this.autoFile) : null;
      previousHistoryFile = existsSync(this.historyFile) ? readFileSync(this.historyFile) : null;
    } catch (error) {
      return refuse(500, "auto-persistence-failed", "Automatic update setting could not be recorded", error instanceof Error ? error.message : undefined);
    }
    try {
      writeAuto(this.autoFile, nextAuto);
      appendHistory(this.historyFile, { at, by: writer.kind === "seat" ? "seat" : "operator", kind: enabled ? "auto-on" : "auto-off",
        target: this.slice.available?.sha ?? "", from: null, outcome: "done", writer, ...(receiptId ? { requestId: receiptId } : {}) });
      if (receiptId) storeAutoSwitchResponse(this.historyFile, receiptId, replaySnapshot);
      this.auto = nextAuto;
      this.committedAutoSwitchSequence = sequence;
    } catch (error) {
      this.auto = autoBeforeCommit;
      try { restoreFile(this.autoFile, previousAutoFile); } catch { /* keep the original write failure */ }
      try { restoreFile(this.historyFile, previousHistoryFile); } catch { /* keep the original write failure */ }
      return refuse(500, "auto-persistence-failed", "Automatic update setting could not be recorded", error instanceof Error ? error.message : undefined);
    }
    if (!enabled && !this.hasAutoCustody()) this.endDrain();
    this.changes.emit();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    // The automatic target is judged by a check made while they are on.
    if (enabled) { if (this.slice.autoTarget === undefined && this.slice.check.state !== "checking") void this.check(); else this.ensureChecked(); void this.autoTick(); }
    else this.schedulePoll();
    return { ok: true, ...(receiptId ? { replaySnapshot } : {}) };
  }

  private unsafeLegacyAuto(decision: ModeDecision): boolean {
    return decision.mode === "checkout" && decision.record?.launcher.relaunch !== 1
      && (decision.supervision === "adopted" || !!this.deps.env.LLV_TOKEN);
  }

  private async handManagedCheckout(record: LauncherRecord): Promise<boolean> {
    if (!record.checkout) return false;
    try {
      const raw = JSON.parse(readFileSync(record.releasePointer, "utf8")) as { checkoutHead?: string };
      return !raw.checkoutHead || raw.checkoutHead !== await headOf(record.checkout);
    } catch { return existsSync(record.releasePointer); }
  }

  private async autoAvailability(decision: ModeDecision): Promise<AutoView["availability"]> {
    if (decision.mode === "managed") {
      try { if (!this.deps.releaseTarget()?.revision) return "no-release-target"; }
      catch { return "no-release-target"; }
    } else {
      if (decision.mode !== "checkout" || !decision.record?.checkout) return decision.mode === "package" ? "packaged" : "launcher-upgrade";
      if (decision.record.launcher.autoAdmission !== 1 || this.unsafeLegacyAuto(decision)) return "launcher-upgrade";
      if (await this.handManagedCheckout(decision.record)) return "hand-managed";
    }
    if (!githubRepositoryOfRemote(this.deps.remote)) return "not-github";
    if (["ahead", "diverged"].includes(this.slice.check.relation ?? "")) return "diverged";
    return "available";
  }

  private async autoView(decision: ModeDecision, snapshot: Snapshot, auto: AutoState = this.auto): Promise<AutoView> {
    if (this.disabledByAdmin) return { availability: "disabled-by-admin", enabled: false, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false, decision: null, drain: null };
    const built = snapshot.installed.sha;
    const target = auto.off ? (this.described.get(auto.off.target) ?? { ...UNKNOWN_REVISION, sha: auto.off.target, short: shortSha(auto.off.target) })
      // With no green revision to install, the offered one and its verdict
      // say what automatic updates wait for.
      : auto.drain ? auto.drain.target : auto.managedPending?.target ?? this.autoAvailable() ?? this.slice.available ?? (built && (snapshot.serving.web?.sha !== built || snapshot.serving.runtimeHost?.sha !== built) ? snapshot.installed : null);
    const sha = target?.sha ?? null;
    const pending = auto.pending;
    const managedPending = auto.managedPending;
    const artifact = decision.mode === "managed" && auto.artifactGreen?.target === sha ? auto.artifactGreen?.verdict : null;
    const green = artifact && artifact.state !== "green" ? artifact : sha ? auto.green[sha] ?? null : null;
    const phase: AutoView["phase"] = !auto.enabled && !pending && !managedPending ? "idle"
      : pending ? pending.role === "web" ? "restarting-web" : "restarting-host"
      : managedPending || decision.mode === "managed" && snapshot.update.state === "running" && snapshot.update.trigger === "auto" ? "deploying"
      : snapshot.update.state === "running" && snapshot.update.trigger === "auto" ? "building"
      : green && green.state !== "green" ? "not-green"
      : auto.waitingSince ? "waiting"
      : sha && !green ? "checks" : "idle";
    return { availability: (await this.autoAvailability(decision)), enabled: auto.enabled, off: auto.off, phase, target, green,
      blockers: phase === "waiting" ? this.autoBlockers ?? auto.lastBlockers : null,
      deferred: auto.deferred ?? null,
      waitingSince: auto.waitingSince, longWait: auto.enabled && !auto.drain?.admitted && !!auto.waitingSince && this.deps.now() - Date.parse(auto.waitingSince) >= DRAIN_NOTICE_MS,
      decision: auto.enabled && !auto.drain?.admitted && auto.drain?.overranAt && !auto.drain.acknowledgedAt ? { id: auto.drain.id, at: auto.drain.overranAt, project: this.deps.updateProject?.() ?? "Delegatus", blockers: auto.lastBlockers ?? auto.drain.blockers } : null,
      drain: auto.enabled && auto.waitingSince && !auto.deferred ? auto.drain
        ? auto.drain.overranAt ? { state: "overran", at: auto.drain.overranAt, ...(auto.drain.acknowledgedAt ? { choice: auto.drain.force ? "deploy-now" as const : "keep-waiting" as const } : {}) }
          : { state: "draining", at: auto.drain.since }
        : null : null,
      changedAt: auto.changedAt, changedBy: auto.changedBy };
  }

  /** Re-read durable facts on every pass. A web restart replaces this object
      between the two restart requests, so no in-memory phase is authoritative. */
  async autoTick(): Promise<void> {
    // Renew accepted custody, or expire waiting, even while an earlier
    // GitHub or host observation awaits. I/O cannot extend the waiting bound.
    try { this.refreshDrain(); }
    catch (error) {
      console.error("[self-update] drain renewal failed", error instanceof Error ? error.name : "unknown");
      return;
    }
    if (this.stopped || this.autoRunning) return;
    this.autoRunning = true;
    try {
      const quiet = this.deps.quiet;
      if (quiet?.reconcileLaunchSetup) await quiet.reconcileLaunchSetup(Date.now() + LAUNCH_SETUP_CLEANUP_WAIT_MS);
      if (!this.stopped) await this.runAutoTick();
    }
    catch (error) { console.error("[self-update] automatic tick failed", error instanceof Error ? error.name : "unknown"); }
    finally { this.autoRunning = false; }
  }

  private finishFailedApply(): void {
    const intent = this.apply.current;
    if (!intent || intent.trigger !== "auto" || intent.state !== "failed") return;
    if (intent.admissionRefused) {
      // A refused admission deployed nothing. The cohort, the operator's
      // decision, the cumulative wait and the captured rollback stay; only
      // the accepted custody ends, so the next tick admits the cohort again.
      const drain = this.auto.drain;
      this.auto = { ...this.auto, quietSince: null, drain: drain ? { ...drain, admitted: false } : null };
      this.admittedWork = null;
      this.saveAuto(); this.refreshDrain();
      if (this.autoEnabled) void this.check();
      return;
    }
    this.auto = { ...this.auto, enabled: false, off: { at: new Date(this.deps.now()).toISOString(), target: intent.target, stage: "restart-web", reason: intent.detail ?? "The release rolled back" } };
    this.auto = { ...this.auto, waitingSince: null, waitingTarget: null, quietSince: null, lastBlockers: null, noticeAt: null, rollbackPointer: null, rollbackCaptured: false };
    this.saveAuto(); this.endDrain();
  }

  private async runAutoTick(): Promise<void> {
    if (this.apply.current?.state === "switching"
      || this.apply.current && activeDrain(this.drainFile, this.deps.now())?.id === this.apply.current.requestId) {
      await this.snapshot();
      if (this.apply.current?.state === "switching") return;
    }
    if (this.apply.current?.state === "failed" && this.apply.current.trigger === "auto" && this.auto.drain?.admitted
      && this.auto.drain.target.sha === this.apply.current.target && !this.auto.pending && !this.auto.managedPending && !this.auto.rollback) this.finishFailedApply();
    // Recover a switch-off persisted before its lease cleanup during a crash.
    if (!this.autoEnabled && !this.hasAutoCustody()) this.endDrain();
    if (!this.autoEnabled && !this.hasAutoCustody()) return;
    // The previous web process may have saved the terminal host status just
    // before it exited. Settle that durable result even if the host is away.
    if (this.auto.managedPending && this.managed && !managedActive(this.managed)) this.finishManagedAuto();
    if (!this.autoEnabled && !this.hasAutoCustody()) return;
    const decision = await this.decide();
    // Older releases could admit a cohort without ever filing an operation.
    // Release that orphan only when no durable work still owns its custody.
    if (this.unsafeLegacyAuto(decision) && this.auto.drain?.admitted && !this.auto.pending
      && !this.auto.managedPending && !this.auto.rollback
      && !["building", "ready", "switching"].includes(this.apply.current?.state ?? "")) {
      this.auto = { ...this.auto, waitingSince: null, waitingTarget: null, quietSince: null,
        rollbackPointer: null, rollbackCaptured: false, lastBlockers: null };
      this.endDrain(); this.saveAuto();
    }
    if ((!this.autoEnabled || (await this.autoAvailability(decision)) !== "available") && !this.hasAutoCustody()) this.endDrain();
    else if (this.auto.drain) this.refreshDrain();
    const drain = this.auto.drain;
    // Operator attention follows the original cohort's age even when checks
    // stop a deployment. Observing it grants no release admission.
    if (this.autoEnabled && drain && !drain.admitted
      && this.deps.now() - Date.parse(drain.since) >= DRAIN_NOTICE_MS) {
      await this.waitForAutoQuiet(await this.snapshot(), drain.target.sha, this.deps.now());
    }
    if (decision.mode === "managed") { await this.runManagedAutoTick(decision); return; }
    if (decision.mode !== "checkout" || !decision.record) return;
    const record = decision.record;
    const snapshot = await this.snapshot();
    const observedHealthy = [snapshot.processes.web, snapshot.processes.runtimeHost]
      .every((process) => process.state === "healthy" && process.lastHealthOk === true);
    const now = this.deps.now();
    const pending = this.auto.pending;
    const manualSuccess = this.auto.drain && snapshot.update.state === "done"
      && snapshot.update.trigger === "operator" && snapshot.update.target === snapshot.installed.sha
      && Date.parse(snapshot.update.startedAt ?? "") >= Date.parse(this.auto.drain.since)
      && (!pending || Date.parse(snapshot.update.startedAt ?? "") >= Date.parse(pending.at));
    if (manualSuccess) {
      if (snapshot.busy || existsSync(record.requestFile) || !observedHealthy
        || [snapshot.serving.web, snapshot.serving.runtimeHost].some((revision) => revision?.sha !== snapshot.installed.sha && revision?.short !== snapshot.installed.short)) return;
      this.auto = { ...this.auto, pending: null, rollback: null };
      await this.finishCheckoutDrain(record);
      return;
    }
    if (this.auto.rollback) {
      const rollback = this.auto.rollback.target;
      const serves = (revision: Revision | null, target: string | null | undefined) => !!target && (revision?.sha === target || revision?.short === shortSha(target));
      const consistent = [rollback, this.auto.drain?.target.sha].some((target) => serves(snapshot.serving.web, target) && serves(snapshot.serving.runtimeHost, target));
      if (observedHealthy && consistent) {
        this.auto = { ...this.auto, rollback: null, waitingSince: null, waitingTarget: null, lastBlockers: null };
        this.endDrain();
      }
      return;
    }
    if (record.launcher.autoAdmission !== 1) {
      const entry = pending?.role === "web" ? record.web : record.runtimeHost;
      if (pending && entry.requestId !== pending.requestId) {
        cancelUntakenRequest(record, pending.requestId);
        this.auto = { ...this.auto, pending: null, quietSince: null };
        this.saveAuto();
      }
      // A request taken by a previous release still needs outcome and rollback
      // tracking; no new request may be filed under this launcher.
      if (!pending || entry.requestId !== pending.requestId) return;
    }
    if (pending) {
      const entry = pending.role === "web" ? record.web : record.runtimeHost;
      if (pending.launcherPid !== record.launcher.pid) {
        cancelUntakenRequest(record, pending.requestId);
        this.auto = { ...this.auto, pending: null, quietSince: null };
        this.saveAuto();
        return;
      }
      if (entry.requestId === pending.requestId && (entry.error?.kind === "fell-back" || entry.state === "failed")) {
        this.finishAutoRestart(pending, "fell-back", entry.error?.kind === "fell-back" ? entry.error.detail : "restart failed", record);
        return;
      }
      if (entry.requestId === pending.requestId && entry.state === "healthy" && entry.error === null
        && entry.revision === shortSha(pending.target)) {
        this.finishAutoRestart(pending, "done", undefined, record);
        return;
      }
      if (entry.requestId !== pending.requestId && !existsSync(record.requestFile) && now - Date.parse(pending.at) > 2_000) {
        this.auto = { ...this.auto, pending: null, quietSince: null };
        this.saveAuto();
        return;
      }
      const deadline = pending.role === "web" ? 5 * 60_000 : 3 * 60_000;
      if (now - Date.parse(pending.at) >= deadline) {
        this.finishAutoRestart(pending, "failed", "the launcher did not take the restart request", record);
      }
      return;
    }
    if (!this.autoEnabled && !this.hasAutoCustody()) return;
    if ((await this.autoAvailability(decision)) !== "available" || (!this.autoEnabled && !this.hasAutoCustody()) || this.auto.pending) return;
    const staleBuilt = snapshot.installed.sha && (snapshot.serving.web?.short !== snapshot.installed.short || snapshot.serving.runtimeHost?.short !== snapshot.installed.short);
    const target = this.auto.drain ? this.auto.drain.target : this.autoAvailable() ?? ((staleBuilt || this.auto.waitingSince) ? snapshot.installed : null);
    if (!target?.sha) return;
    const serves = (revision: Revision | null) => revision?.sha === target.sha || revision?.short === target.short;
    if (snapshot.installed.sha === target.sha && observedHealthy && serves(snapshot.serving.web) && serves(snapshot.serving.runtimeHost)) {
      if (this.auto.waitingSince) await this.finishCheckoutDrain(record);
      return;
    }
    const cohortQuiet = await this.waitForAutoQuiet(existsSync(record.requestFile) ? { ...snapshot, busy: "restart-web" } : snapshot, target.sha, now);
    let green = await this.autoGreen(target.sha, record.checkout!, now);
    if (green.state !== "green") {
      if (green.state === "red") await this.advanceFailedDrain(target, record.checkout!, now);
      return;
    }
    if (snapshot.installed.sha !== target.sha) {
      // Pending updates fence new work before building too: otherwise busy
      // agents can keep consuming the resources the candidate build needs.
      if (!this.autoEnabled && !this.hasAutoCustody()) return;
      // A candidate this install already built is published again without a
      // build, so it waits for no memory.
      const needsMemory = () => !releaseBuilt(releaseDirFor(record.releasesDir, target.sha), target.sha) && memAvailableMb() < 4_096;
      if (snapshot.busy || this.checking || snapshot.check.state === "checking" || needsMemory()) return;
      green = await this.refreshGreen(target.sha, record.checkout!, green);
      const admissionSnapshot = await this.snapshot();
      if (green.state !== "green" || (!this.autoEnabled && !this.hasAutoCustody()) || this.auto.pending || (!this.draining() && this.autoAvailable()?.sha !== target.sha)
        || this.active() || admissionSnapshot.busy || this.checking || admissionSnapshot.check.state === "checking" || needsMemory()) return;
      const runner = this.runnerFor(record);
      if (!this.auto.rollbackCaptured) {
        this.auto = { ...this.auto, rollbackPointer: existsSync(record.releasePointer) ? readFileSync(record.releasePointer, "utf8") : null, rollbackCaptured: true };
        this.saveAuto();
      }
      this.reserve(record, () => {
        void runner.start(target.sha, { short: target.short, version: target.version, trigger: "auto" })
          .catch((error) => console.error("[self-update] automatic build failed", error instanceof Error ? error.name : "unknown"))
          .finally(() => this.afterUpdate());
      });
      return;
    }
    const quiet = this.deps.quiet;
    if (!quiet || !cohortQuiet) return;
    // Only a switch about to happen asks for the copies: a cohort can wait
    // for hours, and each round of copies is gigabytes. They are taken beside
    // the tick, so the drain keeps being renewed; a later tick switches.
    if (!this.stateCopiesReady()) return;
    const gateFile = restartGateFile(record.requestFile);
    const gateId = beginRestartGate(gateFile);
    if (!gateId) return;
    let requested = false;
    try {
      green = await this.refreshGreen(target.sha, record.checkout!, green);
      if (green.state !== "green") {
        this.auto = { ...this.auto, quietSince: null };
        this.saveAuto();
        return;
      }
      // The launcher may be replaced while the final observations wait.
      this.decision = null;
      const current = await this.decide();
      if (current.mode !== "checkout" || current.record?.launcher.autoAdmission !== 1
        || current.record.launcher.pid !== record.launcher.pid
        || current.record.launcher.startIdentity !== record.launcher.startIdentity
        || (!this.autoEnabled && !this.hasAutoCustody())) return;
      if (!this.hasAutoCustody() && !await this.targetOnBranch(record.checkout!, target.sha)) {
        this.auto = { ...this.auto, quietSince: null };
        this.saveAuto();
        return;
      }
      const finalSnapshot = await this.snapshot();
      const finalProbe = await probeQuiet(finalSnapshot, quiet, this.deps.now(), this.draining(), "live");
      this.autoBlockers = finalProbe.blockers;
      if (!this.quietAdmits(finalProbe) || finalSnapshot.installed.sha !== target.sha || existsSync(record.requestFile)) {
        this.auto = { ...this.auto, quietSince: null, lastBlockers: finalProbe.blockers };
        this.saveAuto();
        return;
      }
      const role: LauncherRole = serves(finalSnapshot.serving.web) ? "runtime-host" : "web";
      const rollbackPointer = this.auto.rollbackCaptured ? this.auto.rollbackPointer : await this.pointerForServing(record, finalSnapshot);
      if (rollbackPointer === undefined) {
        this.autoBlockers = { ...finalProbe.blockers, unreadable: "the release now served by web cannot be identified" };
        this.changes.emit();
        return;
      }
      // Re-read after the rollback pointer's asynchronous Git observation.
      this.decision = null;
      const dispatchActivity = quietDispatchVersion(quiet, this.deps.now());
      const dispatchOwner = { ...record.launcher };
      const admissionDecision = await this.decide();
      if (admissionDecision.mode !== "checkout" || admissionDecision.record?.launcher.autoAdmission !== 1
        || admissionDecision.record.launcher.pid !== record.launcher.pid
        || admissionDecision.record.launcher.startIdentity !== record.launcher.startIdentity) return;
      const admissionSnapshot = await this.snapshot();
      const admissionProbe = await probeQuiet(admissionSnapshot, quiet, this.deps.now(), this.draining(), "live");
      this.autoBlockers = admissionProbe.blockers;
      const recordFile = this.deps.env[LAUNCHER_RECORD_ENV]?.trim();
      const admissionRecord = readLauncherRecord(recordFile || launcherControlFile(record.requestFile, "launcher")) ?? (recordFile ? null : admissionDecision.record);
      if ((!this.autoEnabled && !this.hasAutoCustody()) || this.active() || this.auto.pending || !ownsRestartGate(gateFile, gateId) || !this.quietAdmits(admissionProbe)
        || dispatchActivity === null || dispatchActivity !== quietDispatchVersion(quiet, this.deps.now())
        || quiet.launchSetupBlocker?.()
        || admissionRecord?.launcher.autoAdmission !== 1 || admissionRecord.launcher.pid !== dispatchOwner.pid
        || admissionRecord.launcher.startIdentity !== dispatchOwner.startIdentity || admissionRecord.requestFile !== record.requestFile
        || admissionSnapshot.installed.sha !== target.sha || existsSync(record.requestFile)
        || admissionSnapshot.serving.web?.sha !== finalSnapshot.serving.web?.sha
        || admissionSnapshot.serving.runtimeHost?.sha !== finalSnapshot.serving.runtimeHost?.sha) return;
      if (this.unsafeLegacyAuto(admissionDecision)) return;
      const occupied = this.reserve(record, () => {
        this.beginAutoCustody(target);
        this.auto = { ...this.auto, rollbackPointer, rollbackCaptured: true, quietSince: null };
        if (record.launcher.relaunch === 1) {
          this.apply.begin(record, target.sha, "auto", undefined, { rollbackPointer, state: "ready", autoGateId: gateId });
          this.apply.send(record, gateId);
          this.admittedWork = { gateId, ids: new Set(admissionProbe.work) };
          requested = true;
          this.changes.emit();
          return;
        }
        requestAutoRestart(record, role, target.sha, rollbackPointer, now, gateId, (request) => {
          this.auto = { ...this.auto, pending: request };
          this.persistNow();
        });
        requested = true;
        this.changes.emit();
      });
      if (occupied) return;
    } finally {
      if (!requested) endRestartGate(gateFile, gateId);
    }
  }

  /** One pass at a time, shared by everything that switches a release. */
  private takeStateCopies(): Promise<void> {
    this.stateCopy ??= (this.deps.stateCopies.due() ? this.deps.stateCopies.take() : Promise.resolve())
      .finally(() => { this.stateCopy = null; });
    return this.stateCopy;
  }

  /** Whether an automatic switch has its copies. Starts them when they are
      due, and names a failed attempt among the blockers until the next one. */
  private stateCopiesReady(): boolean {
    if (this.stateCopy) return false;
    if (!this.deps.stateCopies.due()) { this.stateCopyFailure = null; return true; }
    if (this.stateCopyFailure && this.deps.now() - this.stateCopyFailure.at < STATE_COPY_RETRY_MS) {
      if (this.autoBlockers) this.autoBlockers = { ...this.autoBlockers, unreadable: this.stateCopyFailure.reason };
      this.changes.emit();
      return false;
    }
    this.takeStateCopies().then(() => { this.stateCopyFailure = null; }, (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      this.stateCopyFailure = { at: this.deps.now(), reason };
      console.error(`[self-update] ${reason}`);
    }).finally(() => { if (!this.stopped) void this.autoTick(); });
    return false;
  }

  /** The revision automatic updates install: the newest the last check found
      green under the automatic policy, or the offered update when that check
      did not judge one. A red or unfinished tip is never this target. */
  private autoAvailable(): Revision | null {
    return this.slice.autoTarget !== undefined ? this.slice.autoTarget : this.slice.available;
  }

  private async autoGreen(target: string, repo: string, now: number): Promise<GreenVerdict> {
    let green = this.auto.green[target] ?? null;
    if (!green || (["pending", "unknown", "red", "untested-tree"].includes(green.state) && (!green.nextAt || Date.parse(green.nextAt) <= now))) {
      green = await this.greenReader.read(this.deps.remote, this.deps.branch, target, repo, green?.firstReadAt, ["red", "untested-tree"].includes(green?.state ?? ""));
      if (["pending", "unknown", "red", "untested-tree"].includes(green.state)) green = { ...green, nextAt: green.nextAt ?? new Date(now + 15 * 60_000).toISOString() };
      this.auto = { ...this.auto, green: Object.fromEntries(Object.entries({ ...this.auto.green, [target]: green }).slice(-2 * GREEN_SCAN_LIMIT)) };
      this.saveAuto();
    }
    return green;
  }

  private async managedArtifactGreen(target: string, repo: string, now: number, fresh = false): Promise<GreenVerdict> {
    if (!this.greenReader.readArtifact) return { state: "green" };
    const cached = this.auto.artifactGreen;
    if (!fresh && cached?.target === target && (cached.verdict.state === "green" || Date.parse(cached.verdict.nextAt ?? "") > now)) {
      return cached.verdict;
    }
    const verdict = await this.greenReader.readArtifact(this.deps.remote, target, repo);
    const stamped = verdict.state === "green" ? verdict : {
      ...verdict, nextAt: verdict.nextAt ?? new Date(now + 15 * 60_000).toISOString(),
    };
    this.auto = { ...this.auto, artifactGreen: { target, verdict: stamped } };
    this.saveAuto();
    return stamped;
  }

  /** A failed revision that never acquired deployment custody may yield to
      current green main. Keep the cohort's hold and cumulative wait intact. */
  private async advanceFailedDrain(target: Revision, repo: string, now: number, managed = false): Promise<void> {
    const drain = this.auto.drain;
    const candidate = this.autoAvailable();
    const eligible = () => this.autoEnabled && !this.hasAutoCustody() && !this.checking
      && this.slice.check.state === "update-available" && this.autoAvailable()?.sha === candidate?.sha
      && this.auto.drain?.id === drain?.id && this.auto.drain?.target.sha === target.sha
      && this.auto.green[target.sha]?.state === "red"
      && this.runner?.state.state !== "running" && this.savedUpdate?.state !== "running";
    if (!drain || !candidate?.sha || candidate.sha === target.sha || !eligible()) return;
    const cached = await this.autoGreen(candidate.sha, repo, now);
    if (cached.state !== "green" || !eligible()) return;
    const green = await this.refreshGreen(candidate.sha, repo, cached);
    if (green.state !== "green" || !eligible()) return;
    if (managed && ((await this.managedArtifactGreen(candidate.sha, repo, now, true)).state !== "green" || !eligible())) return;
    // Persist the new target before atomically replacing the lease. A crash
    // between these writes leaves the same persistent hold for cold recovery.
    this.auto = { ...this.auto, waitingTarget: candidate.sha, quietSince: null,
      drain: { ...this.auto.drain!, target: candidate } };
    this.saveAuto();
    this.refreshDrain();
    this.changes.emit();
  }

  private async waitForAutoQuiet(snapshot: Snapshot, target: string, now: number): Promise<boolean> {
    if (!this.autoEnabled && !this.hasAutoCustody()) return false;
    if (!this.hasAutoCustody() && this.auto.deferred && now < Date.parse(this.auto.deferred.until)) return false;
    const at = new Date(now).toISOString();
    if (!this.auto.waitingSince) {
      this.auto = { ...this.auto, waitingSince: at, waitingTarget: target };
      this.saveAuto();
    } else if (this.auto.waitingTarget && this.auto.waitingTarget !== target) {
      this.auto = { ...this.auto, waitingTarget: target, quietSince: null };
      this.saveAuto();
    } else if (!this.auto.waitingTarget) {
      this.auto = { ...this.auto, waitingTarget: target };
      this.saveAuto();
    }
    if (!this.draining()) {
      const revision = snapshot.mode === "checkout" && snapshot.installed.sha === target ? snapshot.installed : this.autoAvailable();
      if (revision?.sha === target) {
        const drain = { id: randomUUID(), target: revision, since: at, overranAt: null, blockers: null };
        // Checkpoint ownership before publishing persistent admission. Both
        // writes finish before the next asynchronous observation can launch work.
        this.auto = { ...this.auto, drain, quietSince: null, deferred: null };
        this.saveAuto();
        this.refreshDrain();
      }
    }
    if (!this.deps.quiet) return false;
    const hold = this.auto.drain;
    const version = quietDispatchVersion(this.deps.quiet, now);
    const starts = quietStartEvidence(this.deps.quiet);
    const probe = await probeQuiet(snapshot, this.deps.quiet, now, this.draining(), "live");
    if (hold?.id !== this.auto.drain?.id || hold?.holdSince !== this.auto.drain?.holdSince || this.auto.deferred) return false;
    const stable = version !== null && version === quietDispatchVersion(this.deps.quiet, this.deps.now());
    const currentStarts = quietStartEvidence(this.deps.quiet);
    const initialStartSet = new Set(starts);
    const startsStable = starts !== null && currentStarts !== null
      && currentStarts.every(id => initialStartSet.has(id));
    const window = this.auto.drain?.window;
    if (this.auto.drain) {
      const previousStarts = new Set(window?.starts);
      const previousWork = new Set(window?.work);
      const added = !window?.starts || starts?.some(id => !previousStarts.has(id))
        || probe.work.some(id => !previousWork.has(id));
      const nextWindow = startsStable ? { since: added ? at : window!.since,
        version: stable ? version : window?.version ?? "", starts: [...new Set([...(added ? [] : window!.starts!), ...starts])],
        work: [...new Set([...(added ? [] : window!.work), ...probe.work])] } : undefined;
      if (JSON.stringify(window) !== JSON.stringify(nextWindow)) {
        this.auto = { ...this.auto, drain: { ...this.auto.drain, window: nextWindow } };
        this.saveAuto();
      }
    }
    this.autoBlockers = probe.blockers;
    if (JSON.stringify(this.auto.lastBlockers) !== JSON.stringify(probe.blockers)) {
      this.auto = { ...this.auto, lastBlockers: probe.blockers };
      this.saveAuto();
    }
    const drain = this.auto.drain;
    if (drain && !drain.overranAt && !probe.quiet && now - Date.parse(drain.since) >= DRAIN_NOTICE_MS) {
      this.auto = { ...this.auto, drain: { ...drain, overranAt: at, blockers: probe.blockers } };
      this.saveAuto();
    }
    this.changes.emit();
    if (!stable) {
      if (this.auto.quietSince) { this.auto = { ...this.auto, quietSince: null }; this.saveAuto(); }
      return false;
    }
    if (this.auto.drain?.force && this.quietAdmits(probe)) return true;
    if (this.busyWindowAdmits(probe)) return true;
    if (!probe.quiet) {
      if (this.auto.quietSince) { this.auto = { ...this.auto, quietSince: null }; this.saveAuto(); }
      return false;
    }
    if (!this.auto.quietSince) {
      this.auto = { ...this.auto, quietSince: at };
      this.saveAuto();
      return false;
    }
    return now - Date.parse(this.auto.quietSince) >= 60_000;
  }

  private async finishCheckoutDrain(record: LauncherRecord): Promise<void> {
    this.endDrain();
    const rollback = this.auto.rollbackPointer;
    this.auto = { ...this.auto, waitingSince: null, waitingTarget: null, lastBlockers: null, quietSince: null, noticeAt: null, rollbackPointer: null, rollbackCaptured: false };
    this.saveAuto();
    await this.retain(record, rollback);
  }

  private async retainForCleaner(id: string): Promise<CleanerSlice> {
    const decision = await this.deps.mode();
    if (this.stopped || !diskCleanerAllowed(id) || decision.mode !== "checkout" || !decision.record) return { kept: [], errors: 0 };
    const report = await this.retain(decision.record, null, id);
    if (!report) return { kept: [{ path: decision.record.releasesDir, bytes: 0, reason: "release owner is busy" }], errors: 0 };
    return { kept: report.kept.map(row => ({ path: row.dir, bytes: row.bytes, reason: row.reason })),
      errors: report.errors.length, errorDetails: report.errors.map(reason => ({ reason })) };
  }

  private async retain(record: LauncherRecord, rollback: string | null = null, cleanerId?: string): Promise<RetentionReport | null> {
    if (this.retaining || this.runner?.state.state === "running" || this.pendingRestart || this.auto.pending || this.auto.managedPending
      || this.deploying || managedActive(this.managed)
      || ["building", "ready", "switching"].includes(this.apply.current?.state ?? "")) return null;
    if (existsSync(record.requestFile)) return null;
    this.retaining = true;
    const abort = this.retentionAbort = new AbortController();
    const current = async () => {
      if (this.stopped || cleanerId && !diskCleanerAllowed(cleanerId)) throw new Error("retention owner stopped");
      const file = this.deps.env[LAUNCHER_RECORD_ENV]?.trim() || launcherControlFile(record.requestFile, "launcher");
      const owner = readLauncherRecord(file);
      if (!owner) throw new Error("cannot read launcher record for retention");
      const intent = this.apply.current;
      const inputs: RetentionInputs = {
        rollbackPointers: [rollback, this.heldRetentionRollback, this.auto.rollbackPointer, intent?.rollbackPointer ?? null],
        rollbackPackage: intent?.rollbackPackage?.root,
        inFlight: [
          ...(this.runner && ["running", "failed"].includes(this.runner.state.state) && this.runner.state.releaseDir ? [this.runner.state.releaseDir] : []),
          ...(intent && ["building", "ready", "switching", "failed"].includes(intent.state) ? [releaseDirFor(record.releasesDir, intent.target)] : []),
        ],
      };
      const { readReleasePipelineClaims } = await import("./retention");
      const pipelineClaims = await readReleasePipelineClaims();
      return { record: owner ?? record, inputs, pipelineClaims };
    };
    try {
      if (this.deps.prune) await this.deps.prune(record, rollback);
      // The owner's hold fence: while `retaining` is set, reserve() refuses
      // every build, apply, restart and pointer change, and the automatic
      // rollback capture waits on active(), so no hold lands during the pass.
      else {
        const report = await runRetentionPass(record, (await current()).inputs, { env: this.deps.env, signal: abort.signal, cleanerId,
          reportFile: join(this.deps.dir, "retention.json"), current,
          fence: () => this.retaining && this.retentionAbort === abort && !abort.signal.aborted && !this.stopped });
        this.heldRetentionRollback = null;
        return report;
      }
    } catch (error) {
      if (cleanerId) throw error;
      if (error instanceof SweepWalkDeferred) {
        // Another walk or short memory: the next tick runs the pass, still
        // holding the pointer this one was asked to protect.
        this.heldRetentionRollback = rollback ?? this.heldRetentionRollback;
        return null;
      }
      const message = error instanceof Error ? error.message : String(error);
      try { writeJsonDurably(join(this.deps.dir, "retention.json"), { at: new Date(this.deps.now()).toISOString(), removed: [], reclaimedCacheBytes: 0, kept: [], errors: [message] }); }
      catch (error) { console.error("[self-update] cannot write retention report", error instanceof Error ? error.message : String(error)); }
      console.error("[self-update] release cleanup failed", message);
    } finally { this.retaining = false; this.retentionAbort = null; }
    return null;
  }

  private finishManagedAuto(snapshot?: Snapshot): void {
    const pending = this.auto.managedPending;
    const record = this.managed;
    // A manual deployment can finish either a waiting cohort or an accepted
    // recovery. Only its terminal receipt and fresh process health settle custody.
    const unaccepted = !this.hasAutoCustody() && !managedActive(record) ? this.auto.drain : null;
    const manualSuccess = this.auto.drain && record?.trigger === "operator" && record.phase === "succeeded"
      && Date.parse(record.requestedAt) >= Date.parse(this.auto.drain.since)
      && (!pending || Date.parse(record.requestedAt) >= Date.parse(pending.at));
    if (!manualSuccess && !unaccepted && (!pending || !record || managedActive(record)
      || record.idempotencyKey !== managedIdempotencyKey(pending.target.sha, pending.clientKey))) return;
    const failed = !manualSuccess && !unaccepted && record!.phase !== "succeeded";
    const previousRetries = this.auto.candidateRetries?.target === record?.target ? this.auto.candidateRetries?.count ?? 0 : 0;
    const canRetry = failed && record?.phase === "failed" && !!record.retryReason && record.retryReason !== "artifact-evidence"
      && Number.isFinite(Date.parse(record.retryAfter ?? ""))
      && this.autoEnabled && previousRetries < 3;
    if (failed && !canRetry) {
      // A terminal failure can follow web promotion or a failed rollback.
      // Disable future updates immediately, but keep the accepted transaction
      // and its custody until a fresh observation establishes safe succession.
      if (this.autoEnabled || !this.auto.off) {
        this.auto = { ...this.auto, enabled: false, off: { at: new Date(this.deps.now()).toISOString(), target: record!.target,
          stage: "deploy", reason: record!.error || (record!.lost ? "deployment record was lost" : "deployment failed") } };
        this.saveAuto();
      }
    }
    const serves = (revision: Revision | null, target: string | null | undefined) => !!target && (revision?.sha === target || revision?.short === shortSha(target));
    const healthy = snapshot && [snapshot.processes.web, snapshot.processes.runtimeHost]
      .every((process) => process.state === "healthy" && process.lastHealthOk === true);
    // A successful operator deployment accepted during this cohort can also
    // finish it on a newer target. A prior manual receipt cannot release a new drain.
    const settledTargets = manualSuccess ? [record!.target] : unaccepted ? [unaccepted.target.sha]
      : failed ? [pending!.from ?? this.slice.installed?.sha, pending!.target.sha] : [pending!.target.sha];
    const consistent = snapshot && settledTargets
      .some((target) => serves(snapshot.serving.web, target) && serves(snapshot.serving.runtimeHost, target));
    if (!healthy || !consistent) return;
    this.endDrain();
    const now = this.deps.now();
    this.auto = {
      ...this.auto, managedPending: null, waitingSince: null, waitingTarget: null,
      lastBlockers: null, quietSince: null, noticeAt: null,
      ...(canRetry && record ? {
        candidateRetries: { target: record.target, count: previousRetries + 1 },
        deferred: { at: new Date(now).toISOString(), until: record.retryAfter!, reason: "candidate-retry" as const },
      } : !failed ? { candidateRetries: null } : {}),
    };
    this.saveAuto();
  }

  private finishManagedAutoRefusal(target: Revision, reason: string): void {
    this.endDrain();
    this.auto = {
      ...this.auto, enabled: false, managedPending: null, waitingSince: null, waitingTarget: null,
      quietSince: null, lastBlockers: null,
      off: { at: new Date(this.deps.now()).toISOString(), target: target.sha, stage: "deploy", reason },
    };
    this.saveAuto();
  }

  private async runManagedAutoTick(decision: ModeDecision): Promise<void> {
    const snapshot = await this.snapshot();
    let pending = this.auto.managedPending;
    // Keep an operator recovery's current receipt through health observation,
    // including a waiting cohort whose frozen target predates that recovery.
    if (this.auto.drain && this.managed?.trigger === "operator"
      && Date.parse(this.managed.requestedAt) >= Date.parse(this.auto.drain.since)
      && (!pending || Date.parse(this.managed.requestedAt) >= Date.parse(pending.at))
      && (managedActive(this.managed) || this.managed.phase === "succeeded")) return;
    if (pending) {
      const idempotencyKey = managedIdempotencyKey(pending.target.sha, pending.clientKey);
      if (this.managed?.idempotencyKey === idempotencyKey) return;
      // A saved intent can outlive a lost reply and an unrelated prior
      // managed.json record. Query the host without submitting a request:
      // request replay itself creates a deployment for an unknown key.
      let accepted: ViewerDeploymentStatus | null;
      try { accepted = await this.deps.findDeploymentByIdempotencyKey(idempotencyKey); }
      catch { return; }
      if (accepted || pending.deploymentId) {
        const record: ManagedRecord = {
          deploymentId: accepted?.deploymentId ?? pending.deploymentId!, idempotencyKey, trigger: "auto",
          target: accepted?.revision ?? pending.target.sha, targetShort: shortSha(accepted?.revision ?? pending.target.sha), targetVersion: pending.target.version || null,
          requestedAt: accepted?.createdAt ?? pending.at, observed: {}, lastStep: null, finishedAt: null,
          phase: null, error: null, servingProgress: null,
        };
        this.managed = observeDeployment(record, accepted);
        this.saveManaged();
        if (managedActive(this.managed)) this.watchDeployment();
        this.finishManagedAuto();
        if (!managedActive(this.managed) && this.auto.managedPending) await this.snapshot();
        this.changes.emit();
        return;
      }
      // If the switch is off, retain the uncertain identity for observation
      // and do not admit a request. Re-enabling will re-check current policy.
      if (!this.autoEnabled) return;
      if ((this.slice.check.state === "update-available" || this.slice.check.state === "up-to-date")
        && this.autoAvailable()?.sha !== pending.target.sha) {
        // The host does not know this key and a successful check moved past
        // its target. No accepted transaction remains to own launch custody.
        // Recheck admission without resetting the cumulative wait.
        this.endDrain();
        this.auto = { ...this.auto, managedPending: null, waitingTarget: null,
          quietSince: null, lastBlockers: null };
        this.saveAuto();
        pending = null;
      }
    }
    if (!this.autoEnabled) return;
    if ((await this.autoAvailability(decision)) !== "available" || !this.autoEnabled || managedActive(this.managed)
      || this.checking || snapshot.check.state === "checking") return;
    const target = this.draining() ? this.auto.drain!.target : pending?.target ?? this.autoAvailable();
    if (this.slice.check.state !== "update-available" || !target?.sha || (!this.draining() && this.autoAvailable()?.sha !== target.sha)
      || snapshot.installed.sha === target.sha
      || this.managed?.phase === "succeeded" && this.managed.target === target.sha) return;
    const now = this.deps.now();
    if (this.auto.deferred?.reason === "candidate-retry" && this.auto.candidateRetries?.target === target.sha
      && now < Date.parse(this.auto.deferred.until)) return;
    const repo = await this.deps.prepareCheckRepo();
    const artifact = await this.managedArtifactGreen(target.sha, repo, now);
    if (artifact.state !== "green") {
      if (this.auto.drain && !this.hasAutoCustody()) this.endDrain();
      return;
    }
    if (this.auto.deferred?.reason === "candidate-retry") {
      this.auto = { ...this.auto, deferred: null };
      this.saveAuto();
    }
    const cohortQuiet = await this.waitForAutoQuiet(snapshot, target.sha, now);
    let green = await this.autoGreen(target.sha, repo, now);
    if (green.state !== "green") {
      if (green.state === "red") await this.advanceFailedDrain(target, repo, now, true);
      return;
    }
    if (!cohortQuiet) return;
    green = await this.refreshGreen(target.sha, repo, green);
    if (green.state !== "green") { this.auto = { ...this.auto, quietSince: null }; this.saveAuto(); return; }
    const finalSnapshot = await this.snapshot();
    const finalProbe = this.deps.quiet ? await probeQuiet(finalSnapshot, this.deps.quiet, this.deps.now(), this.draining(), "live") : null;
    this.autoBlockers = finalProbe?.blockers ?? null;
    if (!this.quietAdmits(finalProbe) || (!this.draining() && this.autoAvailable()?.sha !== target.sha) || finalSnapshot.installed.sha === target.sha
      || this.checking || finalSnapshot.check.state === "checking" || !this.autoEnabled) {
      this.auto = { ...this.auto, quietSince: null, lastBlockers: finalProbe?.blockers ?? this.auto.lastBlockers };
      this.saveAuto();
      return;
    }
    const gateFile = restartGateFile(join(this.deps.dir, "managed-deploy.intent"));
    const gateId = beginRestartGate(gateFile, this.deps.now());
    if (!gateId) return;
    try {
      // Mode resolution can be asynchronous. Recheck it before admission, then
      // read blockers again so work that starts during that read can veto it.
      this.decision = null;
      const current = await this.decide();
      if (current.mode !== "managed" || (await this.autoAvailability(current)) !== "available" || !this.autoEnabled
        || managedActive(this.managed) || this.checking || this.slice.check.state !== "update-available"
        || (!this.draining() && this.autoAvailable()?.sha !== target.sha)) return;
      green = await this.refreshGreen(target.sha, repo, green);
      const currentArtifact = await this.managedArtifactGreen(target.sha, repo, this.deps.now(), true);
      if (currentArtifact.state !== "green") {
        if (!this.hasAutoCustody()) this.endDrain();
        return;
      }
      // Historical green checks do not establish that a frozen target is still
      // on main. Fetch afresh inside the admission gate, then re-read quiet.
      const reachable = await this.targetOnBranch(repo, target.sha);
      const admissionSnapshot = await this.snapshot();
      const admissionProbe = this.deps.quiet ? await probeQuiet(admissionSnapshot, this.deps.quiet, this.deps.now(), this.draining(), "live") : null;
      this.autoBlockers = admissionProbe?.blockers ?? null;
      if (activeRestartGate(gateFile, this.deps.now()) !== gateId || !reachable || green.state !== "green" || !this.quietAdmits(admissionProbe) || !this.autoEnabled || this.checking || this.active()
        || admissionSnapshot.check.state === "checking" || admissionSnapshot.installed.sha === target.sha
        || (!this.draining() && this.autoAvailable()?.sha !== target.sha)) {
        this.auto = { ...this.auto, quietSince: null, lastBlockers: admissionProbe?.blockers ?? this.auto.lastBlockers };
        this.saveAuto();
        return;
      }
      this.beginAutoCustody(target);
      const clientKey = pending?.clientKey ?? randomUUID();
      if (!pending) {
        this.auto = { ...this.auto, managedPending: { target, clientKey, at: new Date(this.deps.now()).toISOString(), from: admissionSnapshot.serving.web?.sha ?? null }, quietSince: null };
        this.saveAuto();
      }
      const result = await this.deploy(target, clientKey, "auto");
      if (!result.ok && !result.deliveryUncertain) this.finishManagedAutoRefusal(target, result.detail ?? result.error);
    } finally {
      endRestartGate(gateFile, gateId);
    }
  }

  private async targetOnBranch(repo: string, target: string): Promise<boolean> {
    try {
      return await (this.deps.targetOnBranch?.(repo, target)
        ?? targetOnCurrentBranch(repo, this.deps.remote, this.deps.branch, target));
    } catch { return false; } // Missing remote evidence holds admission for retry.
  }

  private async refreshGreen(target: string, checkout: string, prior: GreenVerdict): Promise<GreenVerdict> {
    const verdict = await this.greenReader.read(this.deps.remote, this.deps.branch, target, checkout, prior.firstReadAt, true);
    this.auto = { ...this.auto, green: { ...this.auto.green, [target]: verdict } };
    this.saveAuto();
    return verdict;
  }

  /** The launcher calls this under the held admission gate, immediately before
      taking an automatic request. It is the final read for both restart roles. */
  async admitAutoRestart(requestId: string, gateId: string): Promise<boolean> {
    if (this.disabledByAdmin && !this.hasAutoCustody()) return false;
    const pending = this.auto.pending;
    const activity = quietDispatchVersion(this.deps.quiet, this.deps.now());
    const decision = await this.decide();
    const record = decision.record;
    const apply = this.apply.current;
    if (apply?.state === "switching" && apply.trigger === "auto" && apply.requestId === requestId && record?.checkout) {
      const binding = JSON.stringify(apply);
      const owner = { ...record.launcher };
      if (!ownsRestartGate(restartGateFile(record.requestFile), gateId) || owner.pid !== apply.launcherPid
        || owner.startIdentity !== apply.launcherIdentity) return false;
      const green = await this.refreshGreen(apply.target, record.checkout, this.auto.green[apply.target] ?? { state: "unknown" });
      const reachable = await this.targetOnBranch(record.checkout, apply.target);
      const snapshot = await this.snapshot();
      const quiet = this.deps.quiet ? await probeQuiet({ ...snapshot, busy: null }, this.deps.quiet, this.deps.now(), true, "live") : null;
      // An operator's override lets go of the work the admission saw. A turn
      // or a stage that began after the request was filed was never let go.
      const admitted = this.admittedWork?.gateId === gateId ? this.admittedWork.ids : new Set<string>();
      const known = !!quiet && quiet.work.every((id) => admitted.has(id));
      // LAST awaited read precedes this synchronous fence. No state is consumed
      // by a stale issuer, launcher, request or activity observation.
      const recordFile = this.deps.env[LAUNCHER_RECORD_ENV]?.trim();
      const current = readLauncherRecord(recordFile || launcherControlFile(record.requestFile, "launcher")) ?? (recordFile ? null : decision.record);
      // The launcher asks twice: before it takes the request, and again after
      // its load check, when the request has given way to its preflight trial.
      const filed = (file: string) => {
        try { return JSON.parse(readFileSync(file, "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      };
      let request, trial, durable;
      try {
        request = filed(record.requestFile);
        trial = request ? null : filed(launcherControlFile(record.requestFile, "trial"));
        durable = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8"));
      } catch { return false; }
      const bound = request
        ? request.role === "relaunch" && request.requestId === requestId && request.target === apply.target && request.autoGateId === gateId
          && request.requestedAt === apply.startedAt && request.rollbackPointer === apply.rollbackPointer
        : trial?.state === "preflight" && trial.requestId === requestId && trial.target === apply.target
          && trial.rollbackPointer === apply.rollbackPointer;
      return green.state === "green" && reachable && this.quietAdmits(quiet) && known
        && activity !== null && activity === quietDispatchVersion(this.deps.quiet, this.deps.now())
        && binding === JSON.stringify(this.apply.current) && binding === JSON.stringify(durable)
        && bound === true
        && current?.launcher.pid === owner.pid && current.launcher.startIdentity === owner.startIdentity
        && current.requestFile === record.requestFile && this.deps.processAlive(owner.pid, owner.startIdentity!)
        && ownsRestartGate(restartGateFile(record.requestFile), gateId);
    }
    if (!pending || pending.requestId !== requestId || !record || decision.mode !== "checkout"
      || activeRestartGate(restartGateFile(record.requestFile)) !== gateId) return false;
    const green = await this.refreshGreen(pending.target, record.checkout!, this.auto.green[pending.target] ?? { state: "unknown" });
    // An untaken first web request still needs current main ancestry. Once web
    // has taken the release, host succession keeps that admitted custody.
    const reachable = pending.role !== "web" || record.web.requestId === pending.requestId
      || await this.targetOnBranch(record.checkout!, pending.target);
    const availability = await this.autoAvailability(decision);
    const current = await this.decide();
    const snapshot = await this.snapshot();
    const quiet = this.deps.quiet ? await probeQuiet(snapshot, this.deps.quiet, this.deps.now(), this.draining(), "live") : null;
    // Every asynchronous observation precedes the final admission fence. A
    // replacement request or controller activity must never admit this request.
    if (JSON.stringify(this.auto.pending) !== JSON.stringify(pending)) return false;
    const recordFile = this.deps.env[LAUNCHER_RECORD_ENV]?.trim();
    const currentRecord = recordFile ? readLauncherRecord(recordFile) : current.record;
    if (!this.active() && this.slice.check.state !== "checking" && (this.autoEnabled || this.hasAutoCustody())
      && reachable && green.state === "green" && this.quietAdmits(quiet) && snapshot.installed.sha === pending.target
      && availability === "available" && current.mode === "checkout" && currentRecord?.checkout === record.checkout
      && currentRecord.web.state === "healthy" && currentRecord.runtimeHost.state === "healthy"
      && currentRecord.launcher.pid === pending.launcherPid && currentRecord.launcher.startIdentity === record.launcher.startIdentity
      && currentRecord.launcher.autoAdmission === record.launcher.autoAdmission
      && activeRestartGate(restartGateFile(currentRecord.requestFile)) === gateId) return true;
    this.autoBlockers = quiet?.blockers ?? null;
    this.auto = { ...this.auto, pending: null, quietSince: null, lastBlockers: quiet?.blockers ?? this.auto.lastBlockers };
    this.saveAuto();
    return false;
  }

  private async pointerForServing(record: LauncherRecord, snapshot: Snapshot): Promise<string | null | undefined> {
    const checkoutHead = await headOf(record.checkout!);
    const serving = snapshot.serving.web?.sha;
    if (!serving || !/^[a-f0-9]{40}$/.test(serving)) return undefined;
    if (serving === checkoutHead) return null;
    try {
      const raw = readFileSync(record.releasePointer, "utf8");
      if ((JSON.parse(raw) as { sha?: string }).sha === serving) return raw;
    } catch { /* a newer build already moved the pointer */ }
    const dir = releaseDirFor(record.releasesDir, serving);
    if (!existsSync(join(dir, ".next", "BUILD_ID")) || await headOf(dir) !== serving) return undefined;
    return `${JSON.stringify({ sha: serving, dir, checkoutHead, publishedAt: new Date(this.deps.now()).toISOString() })}\n`;
  }

  /** An operator may override running turns; the transaction still needs
      healthy processes, readable evidence and idle state controllers. */
  private quietAdmits(probe: { quiet: boolean; blockers: QuietBlockers; work: string[] } | null): boolean {
    if (!this.hasAutoCustody() && (!this.auto.drain || this.auto.deferred || this.deps.now() >= Date.parse(this.auto.drain.holdSince ?? this.auto.drain.since) + DRAIN_LEASE_MS)) return false;
    return !!probe && (probe.quiet || this.auto.drain?.force === true
      && !probe.blockers.launchSetup && !probe.blockers.busy && !probe.blockers.unreadable && probe.blockers.memoryMb === null);
  }

  /** Once the held cohort finishes, a stable no-start window can admit
      immediately. A live turn or stage always needs its own safe completion. */
  private busyWindowAdmits(probe: { blockers: QuietBlockers; work: string[] }): boolean {
    const drain = this.auto.drain;
    const window = drain?.window;
    const now = this.deps.now();
    return !!window && window.work.length > 0 && probe.blockers.turns === 0 && probe.blockers.stages === 0
      && (this.hasAutoCustody() || !this.auto.deferred && now < Date.parse(drain!.holdSince ?? drain!.since) + DRAIN_LEASE_MS)
      && now - Date.parse(window.since) >= DRAIN_START_WINDOW_MS
      && window.version === quietDispatchVersion(this.deps.quiet, now)
      && probe.work.every(id => window.work.includes(id))
      && !probe.blockers.busy && !probe.blockers.unreadable && !probe.blockers.operatorActiveAt
      && !probe.blockers.unresolvedBlocking && probe.blockers.memoryMb === null;
  }

  private get drainFile(): string { return join(this.deps.dir, "auto-drain.json"); }

  private draining(): boolean { return !!this.auto.drain; }

  /** A switch controls future admission; a persisted accepted transaction owns
      the hold independently, including the gap between checkout roles. */
  private hasAutoCustody(): boolean {
    return !!this.auto.rollback || this.auto.drain?.admitted === true || !!this.auto.pending || !!this.auto.managedPending;
  }

  private beginAutoCustody(target: Revision): void {
    const drain = this.draining() ? this.auto.drain! : {
      id: randomUUID(), target, since: new Date(this.deps.now()).toISOString(), overranAt: null, blockers: null,
    };
    // The short gate fences this write. Persist renewable custody before the
    // request can be accepted and outlive that gate or this service instance.
    this.auto = { ...this.auto, drain: { ...drain, admitted: true }, deferred: null };
    this.saveAuto();
    writeDrain(this.drainFile, { id: drain.id, target: target.sha, since: drain.since, until: this.deps.now() + DRAIN_LEASE_MS, persistent: true });
  }

  private recoverDrainOwner(): void {
    // Older recovery could copy an apply-owned lease into automatic state.
    // Drop that copy without touching the live hold its apply still owns.
    if (this.auto.drain && this.auto.drain.id === this.apply.current?.requestId) {
      this.auto = { ...this.auto, drain: null };
      this.saveAuto();
    }
    if (this.auto.drain) return;
    const lease = activeDrain(this.drainFile, this.deps.now());
    // A valid older first-publication checkpoint can lack its owner. An
    // unreadable hold stays fenced for repair instead of being reassigned.
    // ApplyController alone releases its request's hold after serving proof.
    if (!lease?.persistent || lease.id === "unreadable" || lease.id === this.apply.current?.requestId
      || !/^[a-f0-9]{40}$/i.test(lease.target)) return;
    const target = [this.auto.managedPending?.target, this.slice.autoTarget, this.slice.available, this.slice.installed]
      .find(revision => revision?.sha === lease.target)
      ?? { ...UNKNOWN_REVISION, sha: lease.target, short: shortSha(lease.target) };
    const admitted = this.hasAutoCustody();
    this.auto = { ...this.auto, waitingSince: this.auto.waitingSince ?? lease.since, waitingTarget: lease.target,
      drain: { id: lease.id, target, since: lease.since, overranAt: null, blockers: this.auto.lastBlockers, admitted } };
    this.saveAuto();
  }

  private refreshDrain(): void {
    this.recoverDrainOwner();
    let drain = this.auto.drain;
    if (!drain || (!this.autoEnabled && !this.hasAutoCustody())) return;
    const now = this.deps.now();
    const custody = this.hasAutoCustody() || !!(this.managed?.trigger === "operator"
      && Date.parse(this.managed.requestedAt) >= Date.parse(drain.since)
      && (managedActive(this.managed) || this.managed.phase === "succeeded"));
    if (!custody && this.auto.deferred) {
      if (now < Date.parse(this.auto.deferred.until)) return;
      drain = { ...drain, holdSince: new Date(now).toISOString(), window: undefined };
      this.auto = { ...this.auto, drain, deferred: null, quietSince: null };
      this.saveAuto();
    }
    const waitingUntil = Date.parse(drain.holdSince ?? drain.since) + DRAIN_LEASE_MS;
    if (!custody && now >= waitingUntil) {
      this.auto = { ...this.auto, drain: { ...drain, window: undefined,
        ...(now - Date.parse(drain.since) >= DRAIN_NOTICE_MS && !drain.overranAt ? { overranAt: new Date(now).toISOString(), blockers: this.auto.lastBlockers } : {}) }, quietSince: null, deferred: {
        at: new Date(waitingUntil).toISOString(), until: new Date(now + DRAIN_LEASE_MS).toISOString(), reason: "launch-hold-expired",
      } };
      this.saveAuto();
      releaseDrain(this.drainFile, drain.id);
      this.wakeLaunches();
      this.changes.emit();
      return;
    }
    writeDrain(this.drainFile, { id: drain.id, target: drain.target.sha, since: drain.since,
      until: now + DRAIN_LEASE_MS, persistent: true, ...(!custody ? { waitingUntil } : {}) });
  }

  private endDrain(): void {
    this.recoverDrainOwner();
    const drain = this.auto.drain;
    if (!drain) return;
    releaseDrain(this.drainFile, drain.id);
    this.auto = { ...this.auto, drain: null, deferred: null };
    this.saveAuto();
    this.wakeLaunches();
  }

  private wakeLaunches(): void {
    this.deps.requestPipelineTick?.();
    const failed = (error: unknown) => console.error("[self-update] delivery wake after the drain failed", error instanceof Error ? error.name : "unknown");
    try { void Promise.resolve(this.deps.kickDeliveryQueue?.()).catch(failed); } catch (error) { failed(error); }
  }

  private finishAutoRestart(pending: NonNullable<AutoState["pending"]>, outcome: "done" | "failed" | "fell-back", detail: string | undefined, record: LauncherRecord): void {
    appendHistory(this.historyFile, { at: new Date(this.deps.now()).toISOString(), by: "auto", kind: pending.role === "web" ? "restart-web" : "restart-host", target: pending.target, from: pending.from, outcome, detail });
    if (outcome === "done") {
      this.auto = { ...this.auto, pending: null, quietSince: null };
    } else {
      cancelUntakenRequest(record, pending.requestId);
      restorePointer(record.releasePointer, pending.rollbackPointer);
      this.auto = { ...this.auto, enabled: false, pending: null, quietSince: null,
        off: { at: new Date(this.deps.now()).toISOString(), target: pending.target, stage: pending.role === "web" ? "restart-web" : "restart-host", reason: detail ?? outcome } };
      // Restoring the pointer does not move the other process. Keep durable
      // custody until a later observation proves both are healthy on rollback.
      this.auto = { ...this.auto, rollback: { target: pending.from } };
    }
    this.saveAuto();
  }

  /** Only the operator route accepts this decision; the drain identity fences
      an old tab from forcing a newer update. Keep waiting retains its cooldown. */
  async decideDrain(id: string, choice: "deploy-now" | "keep-waiting"): Promise<ActionResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    const drain = this.auto.drain;
    if (!this.autoEnabled || !drain || drain.id !== id || !drain.overranAt || drain.acknowledgedAt || drain.admitted) {
      return refuse(409, "auto-switch-superseded", "This automatic update decision is no longer pending");
    }
    this.auto = { ...this.auto, ...(choice === "deploy-now" ? { deferred: null } : {}),
      drain: { ...drain, acknowledgedAt: new Date(this.deps.now()).toISOString(), force: choice === "deploy-now",
        ...(choice === "deploy-now" ? { holdSince: new Date(this.deps.now()).toISOString(), window: undefined } : {}) } };
    this.saveAuto();
    if (choice === "deploy-now") await this.autoTick();
    return { ok: true };
  }

  private readPersisted(): Persisted | null {
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Persisted;
      return parsed && parsed.slice && parsed.slice.check ? parsed : null;
    } catch {
      return null;
    }
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  private persistNow(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    const body: Persisted = { slice: this.slice, update: this.runner?.state ?? this.savedUpdate, pendingRestart: this.pendingRestart,
      autoPending: this.auto.pending, autoRollbackPointer: this.auto.rollbackPointer, autoRollbackCaptured: this.auto.rollbackCaptured };
    writeFileSync(temporary, `${JSON.stringify(body)}\n`);
    renameSync(temporary, this.stateFile);
  }

  saveNow(): void {
    try {
      this.persistNow();
    } catch {
      /* The surface still answers from memory; the next write retries. */
    }
  }

  private changed(): void {
    this.save();
    this.changes.emit();
  }

  async decide(): Promise<ModeDecision> {
    const now = this.deps.now();
    if (this.decision?.value.mode === "managed" && now - this.decision.at < MODE_TTL_MS) return this.decision.value;
    const value = await this.deps.mode();
    if (value.mode === "package" && value.record && !value.record.installRoot) {
      value.record = { ...value.record, installRoot: packageRoot(value.record) };
    }
    if (!value.record && value.mode === "unsupported" && value.reason !== "docker-deployments" && this.deps.web.port) {
      const root = value.installRoot ?? manualInstallRoot();
      if (root) value.installRoot = root;
      const config = root ? cliRuntimeHostConfig(root, { env: { ...this.deps.env, LLV_STATE_DIR: dirname(this.deps.dir) } }) : null;
      const socket = this.deps.env.LLV_RUNTIME_HOST_SOCKET ?? config?.socketPath;
      const id = socket ? /runtime-host-([a-f0-9]+)\.sock$/.exec(socket)?.[1] ?? config?.installId : null;
      const identity = rememberedStartIdentity(this.deps.web.pid);
      if (id && socket && identity) writeAtomic(join(this.deps.dir, `adopt-${id}.json`),
        { pid: this.deps.web.pid, startIdentity: identity, port: this.deps.web.port, socket, ...(root ? { installRoot: root } : {}) });
    }
    if (value.supervision === "adopted" && value.record) {
      const identity = rememberedStartIdentity(this.deps.web.pid);
      if (identity) writeAtomic(launcherControlFile(value.record.requestFile, "adopt"),
        { pid: this.deps.web.pid, startIdentity: identity, port: value.record.port, socket: value.record.socket,
          installRoot: value.record.checkout ?? value.record.installRoot });
    }
    /* A host that does not answer is a moment, never a fact about the
       install: a deployment's own handover replaces the host, and a web
       process promoted mid-deployment asks before the host is back. So that
       answer is never cached, and a managed install stays managed through
       it: by the last managed decision, or by a deployment it recorded as
       still running. */
    if (value.mode === "unsupported" && value.reason === "no-runtime-host") {
      if (this.decision?.value.mode === "managed" || managedActive(this.managed)) return { mode: "managed", reason: null, record: null };
      return value;
    }
    this.decision = { value, at: now };
    return value;
  }

  /* ---------- the check ---------- */

  check(): Promise<void> {
    if (this.checking) return this.checking;
    if (this.comparisonRefreshTimer) clearTimeout(this.comparisonRefreshTimer);
    this.comparisonRefreshTimer = null;
    const epoch = this.comparisonEpoch;
    this.recheckPending = false;
    this.slice = { ...this.slice, check: { ...this.slice.check, state: "checking" } };
    this.changes.emit();
    this.checking = (async () => {
      try {
        const decision = await this.decide();
        if (decision.mode === "package" && decision.record) {
          const root = packageRoot(decision.record);
          const pointer = await new ReleasePointer(decision.record.releasePointer, root).current();
          // The installed version may predate the published revision, or be
          // one the registry never had. It is named by its version alone.
          const version = packageVersion(pointer.dir);
          const available = await registryRevision();
          const installed = await registryRevision(version).catch((): Revision => ({ version, sha: "", short: "", date: "" }));
          const order = comparePackageVersions(available.version, installed.version);
          this.slice = applyCheck(this.slice, { ok: true, installed, available: order > 0 ? available : null,
            relation: order > 0 ? "behind" : order < 0 ? "ahead" : "equal", ahead: order < 0 ? 1 : 0, behind: order > 0 ? 1 : 0, delta: { commits: [], summary: { commitCount: 0, entryCount: 0, counts: [], groups: [] } } }, new Date(this.deps.now()), this.deps.pollMinutes);
          return;
        }
        const input = await this.checkInput(decision);
        const outcome: CheckOutcome = input
          ? await this.deps.check(input)
          : { ok: false, error: "This install cannot check for updates", code: "cannot-check", installed: null };
        const managed = decision.mode === "managed" ? await this.selectManagedUpdate(input, outcome) : undefined;
        if (epoch === this.comparisonEpoch) {
          this.slice = { ...applyCheck(this.slice, outcome, new Date(this.deps.now()), this.autoEnabled ? 15 : this.deps.pollMinutes), managed };
        }
      } catch (error) {
        const failed: CheckOutcome = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof CheckError ? { code: error.code } : {}),
          installed: null,
        };
        if (epoch === this.comparisonEpoch) {
          const managed = this.decision?.value.mode === "managed" ? this.managedUnavailable(failed.error) : undefined;
          this.slice = { ...applyCheck(this.slice, failed, new Date(this.deps.now()), this.autoEnabled ? 15 : this.deps.pollMinutes), managed };
        }
      } finally {
        this.checking = null;
        this.undescribable.clear();
        this.schedulePoll();
        this.saveNow();
        this.changes.emit();
        if (this.recheckPending && !this.stopped) void this.check();
        if (this.autoEnabled) void this.autoTick();
      }
    })();
    return this.checking;
  }

  private async checkInput(decision: ModeDecision): Promise<CheckInput | null> {
    const { remote, branch } = this.deps;
    const github = !!githubRepositoryOfRemote(remote);
    // Automatic updates judge with their own policy and persisted verdicts,
    // and only while they are on: an install with them off reads no more of
    // GitHub than its Update needs.
    const auto = (repo: string, managed: boolean) => github && this.autoEnabled ? {
      auto: async (sha: string) => {
        const verdict = await this.autoGreen(sha, repo, this.deps.now());
        return verdict.state === "green" && managed ? this.managedArtifactGreen(sha, repo, this.deps.now()) : verdict;
      },
    } : {};
    if (decision.mode === "checkout" && decision.record?.checkout) {
      const repo = decision.record.checkout;
      const installed = (await new ReleasePointer(decision.record.releasePointer, repo).current()).sha || "HEAD";
      return { repo, remote, branch, installed, ...(github ? { green: {
        // The policy Update's own admission applies, so what it offers passes.
        manual: (sha: string) => this.greenReader.read(remote, branch, sha, repo, undefined, false, "manual-update"),
        ...auto(repo, false),
      } } : {}) };
    }
    if (decision.mode === "managed") {
      const revision = this.deps.web.revision;
      if (!revision) throw new CheckError("no-release-target", "The serving Viewer revision is unknown");
      // Update installs the selection scan's newest verified revision; the
      // offered tip stays the scan's starting point.
      const repo = await this.deps.prepareCheckRepo();
      const green = auto(repo, true);
      return { repo, remote, branch, installed: revision, fetchInstalled: true, ...("auto" in green ? { green } : {}) };
    }
    return null;
  }

  private async managedServing(): Promise<ManagedServing | null> {
    const host = (await this.deps.hostHealth())?.generation?.revision;
    const viewer = this.deps.web.revision;
    const pointer = this.deps.releaseTarget()?.revision ?? null;
    const exact = (revision: string | undefined | null): revision is string => !!revision && /^[a-f0-9]{40}$/.test(revision);
    return exact(viewer) && exact(host) && (pointer === null || exact(pointer)) ? { viewer, host, pointer } : null;
  }

  private async managedForward(repo: string, serving: ManagedServing, target: string): Promise<boolean> {
    for (const revision of new Set([serving.viewer, serving.host, serving.pointer])) {
      if (!revision || revision === target) continue;
      const ancestry = await runGit(["merge-base", "--is-ancestor", revision, target], repo);
      if (ancestry.code === 1) return false;
      if (ancestry.code !== 0) throw new Error(firstError(ancestry.stderr) || "Could not verify managed update ancestry");
    }
    return true;
  }

  private managedUnavailable(detail: string, nextAt?: string, source?: "github"): ManagedComparison {
    return { selection: { state: "unavailable", detail, ...(nextAt ? { nextAt } : {}), ...(source ? { source } : {}) }, delta: null, behind: 0 };
  }

  private async selectManagedUpdate(input: CheckInput | null, outcome: CheckOutcome): Promise<ManagedComparison> {
    if (!input || !outcome.ok) return this.managedUnavailable(outcome.ok ? "The update repository is unavailable" : outcome.error);
    const tip = outcome.available;
    const noTarget = (state: "up-to-date" | "none" | "measuring", detail?: string): ManagedComparison => ({
      selection: { state, ...(detail ? { detail } : {}) }, delta: null, behind: 0,
    });
    if (!tip) return noTarget("up-to-date", "No verified update is newer than the serving revision");
    if (outcome.relation !== "behind") return noTarget("none", "The serving Viewer is outside the tracked branch history");
    if (!this.greenReader.readArtifact) return this.managedUnavailable("Artifact evidence cannot be verified");

    try {
      const serving = await this.managedServing();
      if (!serving || serving.viewer !== outcome.installed.sha) return this.managedUnavailable("The serving revision identities could not be confirmed");
      const scanFile = join(this.deps.dir, "managed-history-scan.json");
      type HistoryScan = { version: 1; serving: string; tip: string; nextOffset: number; newer: Extract<ManagedUpdateSelection, { state: "ready" }>["newer"]; measuringDetail?: string };
      let savedScan: HistoryScan | null = null;
      try {
        const row = JSON.parse(readFileSync(scanFile, "utf8")) as HistoryScan;
        if (row.version === 1 && row.serving === serving.viewer && row.tip === tip.sha && Number.isSafeInteger(row.nextOffset) && row.nextOffset > 0) savedScan = row;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return this.managedUnavailable("The saved main history scan is unreadable");
      }
      const offset = savedScan?.nextOffset ?? 0;
      const pageSize = 25;
      const history = await trackedUpdateHistory(input.repo, serving.viewer, tip.sha, pageSize, offset);
      let newer: Extract<ManagedUpdateSelection, { state: "ready" }>["newer"] = savedScan?.newer ?? null;
      let measuring: GreenVerdict | undefined = savedScan?.measuringDetail ? { state: "pending", detail: savedScan.measuringDetail } : undefined;
      let failed: GreenVerdict | undefined;
      let reachedServingBoundary = false;
      for (const revision of history) {
        if (!await this.managedForward(input.repo, serving, revision)) { reachedServingBoundary = true; break; }
        const artifact = await this.greenReader.readArtifact(this.deps.remote, revision, input.repo, { required: true });
        const verdict = artifact.state === "green"
          ? await this.greenReader.read(this.deps.remote, this.deps.branch, revision, input.repo, undefined, true, "managed-update")
          : artifact;
        if (verdict.state === "unknown" || verdict.state === "unavailable") {
          return this.managedUnavailable(verdict.detail ?? "GitHub verification is unavailable", verdict.nextAt, "github");
        }
        if (verdict.state === "green") {
          const [target, range] = revision === tip.sha ? [tip, { delta: outcome.delta, behind: outcome.behind }] : await Promise.all([
            this.deps.describe(input.repo, revision), updateRange(input.repo, serving.viewer, revision),
          ]);
          if (offset === 0) rmSync(scanFile, { force: true });
          else writeJsonDurably(scanFile, { version: 1, serving: serving.viewer, tip: tip.sha, nextOffset: offset, newer,
            ...(measuring?.detail ? { measuringDetail: measuring.detail } : {}) });
          return { selection: { state: "ready", target, newer }, ...range, serving };
        }
        const pending = verdict.state === "pending";
        if (revision === tip.sha) newer = { revision: tip, state: pending ? "measuring" : "failed" };
        if (pending) measuring ??= verdict;
        else failed ??= verdict;
      }
      if (!reachedServingBoundary && history.length === pageSize) {
        writeJsonDurably(scanFile, { version: 1, serving: serving.viewer, tip: tip.sha, nextOffset: offset + history.length,
          newer, measuringDetail: measuring?.detail ?? savedScan?.measuringDetail });
        return noTarget("measuring", measuring?.detail ?? savedScan?.measuringDetail ?? "Checking the remaining tracked main revisions");
      }
      rmSync(scanFile, { force: true });
      return measuring ? noTarget("measuring", measuring.detail ?? "Verification is still in progress")
        : noTarget("none", failed?.detail ?? (failed ? "No newer revision passed verification" : "No newer revision is ahead of the serving components"));
    } catch (error) {
      return this.managedUnavailable(error instanceof Error ? error.message : String(error));
    }
  }

  private noVerifiedUpdate(): ActionResult {
    const selection = this.slice.managed?.selection;
    return refuse(409, "no-verified-update", selection && selection.state !== "ready" && selection.detail
      ? selection.detail : "No verified update is available");
  }

  private async managedSelectionStillCurrent(comparison: ManagedComparison): Promise<boolean> {
    const current = await this.managedServing().catch(() => null);
    const selected = comparison.serving;
    return !!current && !!selected && current.viewer === selected.viewer && current.host === selected.host
      && current.pointer === selected.pointer && this.slice.managed === comparison && !this.recheckPending && !this.checking;
  }

  /** Revalidates the verified target at the grant-controlled deployment door. */
  async updateGrantStillVerified(revision: string): Promise<boolean> {
    if (!/^[a-f0-9]{40}$/.test(revision)) return false;
    await this.refreshManaged(true);
    await this.check();
    const comparison = this.slice.managed;
    if (comparison?.selection.state !== "ready" || comparison.selection.target.sha !== revision) return false;
    await this.refreshManaged(true);
    return this.managedSelectionStillCurrent(comparison);
  }

  async updateGrantMayReplayOrAdmit(revision: string, idempotencyKey: string): Promise<boolean> {
    if (await this.deps.findDeploymentByIdempotencyKey(idempotencyKey)) return true;
    return this.updateGrantStillVerified(revision);
  }

  private schedulePoll(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const interval = (this.autoEnabled ? 15 : this.deps.pollMinutes) * 60_000;
    const at = this.slice.check.at ? Date.parse(this.slice.check.at) + interval : this.deps.now() + interval;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.check();
    }, Math.max(1_000, at - this.deps.now()));
    this.pollTimer.unref?.();
  }

  /** The surface opened: check now when nothing current is known. */
  ensureChecked(): void {
    const { check } = this.slice;
    const stale = !check.at || this.deps.now() - Date.parse(check.at) > (this.autoEnabled ? 15 : this.deps.pollMinutes) * 60_000;
    if (check.state === "idle" || (stale && check.state !== "checking")) void this.check();
    else if (!this.pollTimer) this.schedulePoll();
  }

  /* ---------- checkout mode ---------- */

  private runnerFor(record: LauncherRecord): RunnerPort {
    if (this.runner && this.runnerRecord === record.releasePointer) return this.runner;
    if (!record.checkout) {
      this.runner = new PackageRunner(record, this.deps.bun, this.deps.buildEnv(join(this.deps.dir, "work")), join(this.deps.dir, "steps"), () => this.changed());
      this.runnerRecord = record.releasePointer;
      if (this.savedUpdate) this.runner.restore(this.savedUpdate);
      return this.runner;
    }
    const pointer = new ReleasePointer(record.releasePointer, record.checkout!);
    const scratch = join(this.deps.dir, "work");
    this.runner = this.deps.createRunner({
      checkout: record.checkout!,
      remote: this.deps.remote,
      branch: this.deps.branch,
      bun: this.deps.bun,
      logDir: join(this.deps.dir, "steps"),
      releasesDir: record.releasesDir,
      env: this.deps.buildEnv(scratch),
    }, (release, assertReady) => pointer.publish(release, assertReady), () => this.changed());
    this.runnerRecord = record.releasePointer;
    if (this.savedUpdate && this.savedUpdate.steps.every((step) => (CHECKOUT_STEPS as readonly string[]).includes(step.name))) {
      this.runner.restore(this.savedUpdate);
    }
    return this.runner;
  }

  stepLog(step: CheckoutStepName): string | null {
    const path = join(this.deps.dir, "steps", `${step}.log`);
    try { return readFileSync(path, "utf8"); } catch { return existsSync(path) ? "" : null; }
  }

  /* ---------- actions ---------- */

  private adminRefusal(): ActionResult {
    return refuse(403, "updates-disabled", "Built-in updates are disabled by the administrator. Use the installation’s command-line update procedure.");
  }

  /** No await may separate this check from the custody write it admits. */
  private reserve(record: LauncherRecord, write: () => void, ownedApply?: string): ActionResult | null {
    const intent = this.apply.current;
    if (this.retaining || this.runner?.state.state === "running" || managedActive(this.managed)
      || intent && ["building", "ready", "switching"].includes(intent.state) && intent.requestId !== ownedApply) return busy("update");
    if (this.pendingRestart) return busy(this.pendingRestart.role === "web" ? "restart-web" : "restart-runtime-host");
    if (this.auto.pending) return busy(this.auto.pending.role === "web" ? "restart-web" : "restart-runtime-host");
    if (existsSync(record.requestFile)) {
      let role: string | undefined;
      try { role = JSON.parse(readFileSync(record.requestFile, "utf8")).role; } catch { /* Unreadable custody remains occupied. */ }
      return busy(role === "web" ? "restart-web" : role === "runtime-host" ? "restart-runtime-host" : "update");
    }
    const file = this.deps.env[LAUNCHER_RECORD_ENV]?.trim() || launcherControlFile(record.requestFile, "launcher");
    const owner = readLauncherRecord(file) ?? (existsSync(file) ? null : record);
    if (!owner || owner.launcher.pid !== record.launcher.pid || owner.launcher.startIdentity !== record.launcher.startIdentity
      || !owner.launcher.startIdentity || !this.deps.processAlive(owner.launcher.pid, owner.launcher.startIdentity))
      return refuse(409, "cannot-restart", "The launcher identity changed; dispatch was refused");
    try { write(); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST" && existsSync(record.requestFile))
        return this.reserve(record, () => {}) ?? busy("update");
      throw error;
    }
    return null;
  }

  async startUpdate(clientKey: string): Promise<ActionResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    if (this.retaining) return busy("update");
    const decision = await this.decide();
    if (decision.mode === "managed") {
      if (this.managedAdmission) {
        return this.managedAdmission.clientKey === clientKey ? this.managedAdmission.result : busy("update");
      }
      const result = this.startManagedUpdate(clientKey).finally(() => {
        if (this.managedAdmission?.clientKey === clientKey) this.managedAdmission = null;
      });
      this.managedAdmission = { clientKey, result };
      return result;
    }
    const snapshot = await this.snapshot();
    if (snapshot.busy) return busy(snapshot.busy);
    if (this.apply.current?.state === "ready") return refuse(409, "cannot-update", "Restart the launcher using the install action before another update");
    let available = this.slice.available;
    const rebuild = !available && (decision.mode === "checkout" || decision.mode === "package") && decision.record
      && ((decision.mode === "checkout" && await this.handManagedCheckout(decision.record)) || snapshot.action?.id === "update-first")
      && this.slice.check.relation === "equal" && !!snapshot.installed.sha;
    if (rebuild) available = snapshot.installed;
    if ((!rebuild && this.slice.check.state !== "update-available") || !available) return refuse(409, "no-update", "No update is available; run a check first");
    if (!/^[a-f0-9]{40}$/.test(available.sha)) return refuse(409, "cannot-update", "The published package names no revision; update it with the package manager it came from");
    if ((decision.mode === "checkout" || decision.mode === "package") && decision.record) {
      const admission = await this.operatorRevisionAdmission(decision.record, available.sha);
      if (!admission.ok) return admission;
      const fresh = await this.snapshot();
      if (fresh.busy) return busy(fresh.busy);
      const started = this.startCheckout(decision.record, available);
      return started.ok ? admission : started;
    }
    return refuse(409, "cannot-update", "This install cannot update itself");
  }

  private async startManagedUpdate(clientKey: string): Promise<ActionResult> {
    try { managedIdempotencyKey("0".repeat(40), clientKey); }
    catch { return refuse(400, "cannot-update", "The update request key is invalid"); }
    await this.refreshManaged(true);
    const snapshot = await this.snapshot();
    if (snapshot.busy) return busy(snapshot.busy);
    if (this.managed?.trigger === "operator" && this.managed.idempotencyKey === managedIdempotencyKey(this.managed.target, clientKey)) {
      return { ok: true };
    }
    const intentFile = join(this.deps.dir, `managed-intent-${clientKey}.json`);
    let bound: Revision | null = null;
    try {
      const saved = JSON.parse(readFileSync(intentFile, "utf8")) as { version?: unknown; clientKey?: unknown; target?: Revision };
      if (saved.version !== 1 || saved.clientKey !== clientKey || !saved.target || !/^[a-f0-9]{40}$/.test(saved.target.sha)) {
        return refuse(409, "cannot-update", "The saved update intent is unreadable; check for updates before retrying");
      }
      bound = saved.target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse(409, "cannot-update", "The saved update intent is unreadable; check for updates before retrying");
    }
    // A durable binding can be left behind before the host admits anything.
    // Replay it directly only when the host proves that the key already owns
    // a receipt; otherwise recheck current eligibility before first admission.
    if (bound) {
      const idempotencyKey = managedIdempotencyKey(bound.sha, clientKey);
      const admitted = await this.deps.findDeploymentByIdempotencyKey(idempotencyKey).catch(() => null);
      if (admitted) return this.deploy(bound, clientKey);
    }
    await this.check();
    const comparison = this.slice.managed;
    if (!comparison || comparison.selection.state !== "ready") return this.noVerifiedUpdate();
    if (bound && comparison.selection.target.sha !== bound.sha) {
      return refuse(409, "no-verified-update", "The saved update target is no longer the newest verified revision. Check for updates again.");
    }
    await this.refreshManaged(true);
    if (!await this.managedSelectionStillCurrent(comparison)) {
      return refuse(409, "no-verified-update", "The serving revisions changed. Check for updates again.");
    }
    if (this.retaining || managedActive(this.displayedManaged())) return busy("update");
    writeJsonDurably(intentFile, { version: 1, clientKey, target: comparison.selection.target, createdAt: new Date(this.deps.now()).toISOString() });
    return this.deploy(comparison.selection.target, clientKey);
  }

  async startUpdateAgent(updateId: string, lang: "en" | "uk", authorize: () => boolean): Promise<ActionResult | UpdateAgentResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    const stale = () => refuse(409, "stale-update", "The failed update changed or another update is running. Refresh the Update panel.");
    await this.refreshManaged(true);
    const snapshot = await this.snapshot();
    if (failedUpdateId(snapshot) !== updateId || this.managedAdmission) return stale();
    const ports = this.deps.updateAgent ?? productionUpdateAgentPorts;
    if (snapshot.updateAgent?.conversationId) return { ok: true, state: "live", conversationId: snapshot.updateAgent.conversationId };

    let target: string;
    let grantTarget: string | null = null;
    let comparison: ManagedComparison | undefined;
    if (snapshot.mode === "managed") {
      await this.check();
      comparison = this.slice.managed;
      const verified = comparison?.selection.state === "ready" ? comparison.selection.target.sha : null;
      target = verified ?? snapshot.update.target ?? "";
      if (!/^[a-f0-9]{40}$/.test(target)) return stale();
      if (verified) grantTarget = verified;
      else comparison = undefined;
    } else {
      const decision = await this.decide();
      if (!decision.record?.checkout || !snapshot.update.target || !/^[a-f0-9]{40}$/.test(snapshot.update.target)) return stale();
      target = snapshot.update.target;
      grantTarget = target;
      const green = await this.installRevisionGreen(decision.record, target, "exact-deploy");
      if (green.state !== "green") return revisionRefusal(green);
    }

    const fresh = await this.snapshot();
    if (failedUpdateId(fresh) !== updateId) return stale();
    const result = await launchUpdateAgent(this.deps.dir, updateId, target, fresh, lang, ports, async () => {
      await this.refreshManaged(true);
      const current = await this.snapshot();
      const eligible = !comparison || await this.managedSelectionStillCurrent(comparison);
      return eligible && authorize() && failedUpdateId(current) === updateId && !this.managedAdmission
        && !managedActive(this.displayedManaged());
    }, grantTarget);
    if (result.ok) this.changes.emit();
    return result;
  }

  async retry(): Promise<ActionResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    const decision = await this.decide();
    if ((decision.mode === "checkout" || decision.mode === "package") && decision.record) {
      const runner = this.runnerFor(decision.record);
      const snapshot = await this.snapshot();
      if (snapshot.busy) return busy(snapshot.busy);
      if (runner.state.state !== "failed" && this.apply.current?.state !== "failed") return refuse(409, "not-failed", "Only a failed update can be retried");
      const admission = await this.operatorRevisionAdmission(decision.record, runner.state.target!);
      if (!admission.ok) return admission;
      const fresh = await this.snapshot();
      if (fresh.busy) return busy(fresh.busy);
      const occupied = this.reserve(decision.record, () => this.apply.begin(decision.record!, runner.state.target!, "operator"));
      if (occupied) return occupied;
      const attempt = runner.state.state === "failed" ? runner.retry() : runner.start(runner.state.target!, { short: runner.state.targetShort ?? undefined, version: runner.state.targetVersion ?? undefined, trigger: "operator" });
      void attempt.then(() => this.applyBuilt()).catch(error => this.failApply(error)).finally(() => this.afterUpdate());
      return admission;
    }
    if (decision.mode === "managed") return refuse(409, "use-update", "Use Update to install the newest verified version");
    return refuse(409, "cannot-update", "This install cannot update itself");
  }

  private async operatorRevisionAdmission(record: LauncherRecord, target: string): Promise<ActionResult> {
    if (!githubRepositoryOfRemote(this.deps.remote)) return record.checkout ? { ok: true } : revisionRefusal({ state: "unknown" });
    const green = await this.installRevisionGreen(record, target, "manual-update");
    if (green.state !== "green") return revisionRefusal(green);
    return { ok: true, ...(green.optionalCheckFailures?.length ? { optionalCheckFailures: green.optionalCheckFailures } : {}) };
  }

  private async installRevisionGreen(record: LauncherRecord, target: string, policy: "manual-update" | "exact-deploy"): Promise<GreenVerdict> {
    const repo = record.checkout ?? await this.deps.prepareCheckRepo();
    if (!record.checkout) {
      try { await ensureCommit(repo, this.deps.remote, this.deps.branch, target); }
      catch (error) { return { state: "unknown", detail: error instanceof Error ? error.message : String(error) }; }
    }
    return this.greenReader.read(this.deps.remote, this.deps.branch, target, repo, undefined, true, policy);
  }

  private startCheckout(record: LauncherRecord, target: Revision, trigger: "operator" | "seat" = "operator", deploymentId?: string): ActionResult {
    const occupied = this.reserve(record, () => this.apply.begin(record, target.sha, trigger, deploymentId));
    if (occupied) return occupied;
    const runner = this.runnerFor(record);
    void runner.start(target.sha, { short: target.short, version: target.version, trigger })
      .then(() => this.applyBuilt()).catch(error => this.failApply(error)).finally(() => this.afterUpdate());
    return { ok: true };
  }

  private failApply(error: unknown): void {
    if (error instanceof LaunchSetupApplyRefusal) {
      const current = this.apply.current;
      let durable;
      try { durable = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8")); } catch { /* custody is unresolved */ }
      if (current?.requestId === error.requestId && ["building", "ready"].includes(current.state)
        && JSON.stringify(current) === JSON.stringify(durable)) {
        this.apply.restoreUntaken();
        releaseDrain(this.drainFile, current.requestId);
        this.apply.patch({ state: "failed", detail: error.message });
      }
      this.changes.emit();
      return;
    }
    if (error instanceof StaleApplyDispatch) { this.changes.emit(); return; }
    if (this.apply.current?.state !== "switching") this.apply.restoreUntaken();
    if (this.apply.current) releaseDrain(this.drainFile, this.apply.current.requestId);
    this.apply.patch({ state: "failed", detail: error instanceof Error ? error.message : String(error) });
    this.changes.emit();
  }

  private async waitForLaunchSetup(intent: { requestId: string; target: string; startedAt: string }): Promise<void> {
    const quiet = this.deps.quiet;
    if (!quiet?.launchSetupBlocker) return;
    const deadline = performance.now() + LAUNCH_SETUP_WAIT_MS;
    const waitingUntil = this.deps.now() + LAUNCH_SETUP_WAIT_MS + DEPLOY_ADMISSION_WAIT_MS;
    const assertCurrent = () => {
      if (this.stopped || this.apply.current?.requestId !== intent.requestId) {
        throw new StaleApplyDispatch("Update custody changed while waiting for stage launch setup");
      }
    };
    for (;;) {
      assertCurrent();
      if (!activeDrain(this.drainFile, this.deps.now())) {
        writeDrain(this.drainFile, { id: intent.requestId, target: intent.target, since: intent.startedAt,
          until: waitingUntil, waitingUntil });
      }
      const cleanupBudget = Math.min(LAUNCH_SETUP_CLEANUP_WAIT_MS, deadline - performance.now());
      if (cleanupBudget > 0 && quiet.reconcileLaunchSetup) {
        await quiet.reconcileLaunchSetup(Date.now() + cleanupBudget);
        assertCurrent();
      }
      const blocked = quiet.launchSetupBlocker();
      if (!blocked) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new LaunchSetupApplyRefusal(intent.requestId, blocked, quiet);
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
  }

  private async applyBuilt(): Promise<void> {
    if (this.runner?.state.state !== "done") { this.failApply(updateFailureDetail(this.runner?.state)); return; }
    if (this.slice.available?.sha === this.runner.state.target) this.slice = { ...this.slice, installed: this.slice.available, available: null,
      check: { ...this.slice.check, state: "up-to-date", relation: "equal", ahead: 0, behind: 0, delta: null } };
    this.saveNow();
    // Normally still "building": the current release serves, new work is
    // admitted, and a Viewer that stops here leaves an apply the next one
    // settles as failed. An apply recovered as "ready" passes here too.
    const waiting = { requestId: this.apply.current?.requestId, state: this.apply.current?.state };
    await this.takeStateCopies();
    if (this.stopped || this.apply.current?.requestId !== waiting.requestId || this.apply.current?.state !== waiting.state) {
      throw new StaleApplyDispatch("Update custody changed while the state databases were copied");
    }
    this.apply.patch({ state: "ready" });
    const applyIntent = this.apply.current!;
    const binding = JSON.stringify(applyIntent);
    await this.waitForLaunchSetup(applyIntent);
    if (applyIntent.deploymentId) await this.protectedWork?.prepare(applyIntent.deploymentId);
    const activity = quietDispatchVersion(this.deps.quiet, this.deps.now());
    const current = await this.decide();
    if (!current.record) throw new StaleApplyDispatch("The launcher is unavailable; accepted custody is retained");
    const file = this.deps.env[LAUNCHER_RECORD_ENV]?.trim();
    const record = readLauncherRecord(file || launcherControlFile(current.record.requestFile, "launcher")) ?? (file ? null : current.record);
    let durable;
    try { durable = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8")); } catch { /* refused below */ }
    const blockingLaunch = this.deps.quiet?.launchSetupBlocker?.();
    // The decision's final await cannot transfer the accepted apply to a
    // different issuer, launcher, request, or newly started work.
    if (!record || binding !== JSON.stringify(this.apply.current) || binding !== JSON.stringify(durable)
      || record.launcher.pid !== this.apply.current?.launcherPid || record.launcher.startIdentity !== this.apply.current?.launcherIdentity
      || !record.launcher.startIdentity || !this.deps.processAlive(record.launcher.pid, record.launcher.startIdentity)
      || existsSync(record.requestFile) || this.deps.quiet && activity === null
      || activity !== quietDispatchVersion(this.deps.quiet, this.deps.now()) || blockingLaunch) {
      if (blockingLaunch) throw new LaunchSetupApplyRefusal(applyIntent.requestId, blockingLaunch, this.deps.quiet);
      throw new StaleApplyDispatch("Stale apply dispatch was refused; accepted custody is retained");
    }
    if (current.record.launcher.relaunch === 1) {
      const occupied = this.reserve(current.record, () => this.apply.send(current.record!), this.apply.current!.requestId);
      if (occupied) throw new StaleApplyDispatch(occupied.ok ? "Apply reservation failed" : occupied.error);
    }
    else {
      const intent = this.apply.current!;
      let previousEntry: string | undefined;
      try { previousEntry = readFileSync(`/proc/${current.record.launcher.pid}/cmdline`, "utf8").split("\0").find(arg => arg.endsWith("/bin/cli.mjs")); } catch { /* The recorded serving release is available on macOS too. */ }
      if (!previousEntry) {
        let previousRoot = current.record.checkout ?? current.record.installRoot;
        try { previousRoot = JSON.parse(intent.rollbackPointer ?? "{}").dir ?? previousRoot; } catch { /* no prior published release */ }
        if (previousRoot) previousEntry = join(previousRoot, "bin", "cli.mjs");
      }
      if (!previousEntry || !this.deps.processAlive(current.record.launcher.pid, current.record.launcher.startIdentity!)) throw new Error("The launcher identity changed");
      const action = await this.actionFor(current);
      const finalRecord = readLauncherRecord(file || launcherControlFile(current.record.requestFile, "launcher")) ?? (file ? null : current.record);
      let finalIntent;
      try { finalIntent = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8")); } catch { /* refused below */ }
      const lateBlockingLaunch = this.deps.quiet?.launchSetupBlocker?.();
      if (!finalRecord || finalRecord.launcher.pid !== intent.launcherPid || finalRecord.launcher.startIdentity !== intent.launcherIdentity
        || JSON.stringify(finalIntent) !== binding || JSON.stringify(this.apply.current) !== binding
        || this.deps.quiet && activity === null || activity !== quietDispatchVersion(this.deps.quiet, this.deps.now())
        || lateBlockingLaunch || existsSync(current.record.requestFile)) {
        if (lateBlockingLaunch) throw new LaunchSetupApplyRefusal(intent.requestId, lateBlockingLaunch, this.deps.quiet);
        throw new StaleApplyDispatch("Stale credential preflight was refused; accepted custody is retained");
      }
      writeAtomic(launcherControlFile(current.record.requestFile, "trial"), {
        requestId: intent.requestId, target: intent.target, rollbackPointer: intent.rollbackPointer, previousEntry, state: "starting", at: intent.startedAt,
      });
      this.apply.patch({ externalRestart: true });
      if (action?.id === "restart-service") {
        const result = await this.executeInstallAction();
        if (!result.ok) throw new Error(result.error);
      }
    }
    // Terminal upgrades remain ready, with the single command on the card.
    this.changes.emit();
  }

  /** Launcher custody for this install lives in the state directory this
      service was given. The ambient environment is ignored for that path. */
  private custodyEnvironment(): NodeJS.ProcessEnv {
    return { ...process.env, ...this.deps.env, LLV_STATE_DIR: dirname(this.deps.dir) };
  }

  private async actionFor(decision: ModeDecision): Promise<InstallAction | null> {
    return this.deps.install ? this.deps.install.action(decision) : installAction(decision, undefined, decision.record?.checkout ?? (decision.record ? packageRoot(decision.record) : decision.installRoot),
      () => quietDispatchVersion(this.deps.quiet, this.deps.now()));
  }

  async performInstallAction(): Promise<ActionResult> {
    if (this.disabledByAdmin) return this.adminRefusal();
    return this.executeInstallAction();
  }

  /** Shared handoff for the public action and an already admitted apply.
      External deployments have their own admission, independent of the
      administrator's policy for new built-in update requests. */
  private async executeInstallAction(): Promise<ActionResult> {
    const decision = await this.decide();
    const action = await this.actionFor(decision);
    if (!action || !action.button || action.id === "update-first") return refuse(409, "cannot-restart", "The install action must be performed from its terminal");
    const record = decision.record;
    let admission: ActionResult = { ok: true };
    if (record && action.id === "restart-service") {
      let intent = this.apply.current;
      if (!intent || ["done", "failed"].includes(intent.state)) {
        const release = await new ReleasePointer(record.releasePointer, record.checkout ?? packageRoot(record)).current();
        if (!/^[a-f0-9]{40}$/.test(release.sha)) return refuse(409, "cannot-restart", "Build the launcher upgrade first");
        if (githubRepositoryOfRemote(this.deps.remote)) {
          admission = await this.operatorRevisionAdmission(record, release.sha);
          if (!admission.ok) return admission;
        }
        if (this.active() || this.apply.current && ["building", "ready", "switching"].includes(this.apply.current.state)) return busy("update");
        // Old code may have published the candidate and switched only web.
        // The resident host identifies the prior coherent release; capturing
        // the current pointer here would restore the failed candidate again.
        const serving = await this.snapshot();
        if (serving.processes.runtimeHost.state !== "healthy" || serving.processes.runtimeHost.lastHealthOk !== true) {
          return refuse(409, "cannot-restart", "The serving runtime host must be healthy before a launcher upgrade");
        }
        const rollbackPointer = record.checkout ? await this.pointerForServing(record, {
          ...serving, serving: { ...serving.serving, web: serving.serving.runtimeHost },
        }) : null;
        if (rollbackPointer === undefined) return refuse(409, "cannot-restart", "The prior serving release cannot be verified");
        if (this.active() || this.apply.current && ["building", "ready", "switching"].includes(this.apply.current.state)) return busy("update");
        const occupied = this.reserve(record, () => this.apply.begin(record, release.sha, "operator", undefined, { rollbackPointer,
          rollbackRevision: record.checkout ? serving.serving.runtimeHost?.short ?? null : null, state: "building" }));
        if (occupied) return occupied;
        this.apply.patch({ externalRestart: true });
        try { await this.waitForLaunchSetup(this.apply.current!); }
        catch (error) { this.failApply(error); return refuse(409, "cannot-restart", error instanceof Error ? error.message : String(error)); }
        // An old bootstrap cannot read the trial if the new entry fails before
        // loading its recovery code. Reject that entry before stopping anything.
        const scratch = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/var/tmp", "delegatus-upgrade-preflight-"));
        let loads = false;
        const preflightBinding = JSON.stringify(this.apply.current);
        const preflightActivity = quietDispatchVersion(this.deps.quiet, this.deps.now());
        try {
          mkdirSync(join(scratch, "tmp"));
          const environment: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])),
            PATH: process.env.PATH, NODE_ENV: "test", HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), XDG_CACHE_HOME: join(scratch, "cache"),
            TMPDIR: join(scratch, "tmp"), LLV_STATE_DIR: join(scratch, "state"), LLV_LAUNCHER_REEXEC: "1",
            LLV_LAUNCHER_INSTALL_ROOT: record.checkout ?? packageRoot(record) };
          loads = (await realExec(this.deps.bun, ["--bun", join(release.dir, "bin", "cli.mjs"), "--version"], release.dir, environment,
            { timeoutMs: 30_000, maxOutputBytes: 64 * 1024 })).code === 0;
        } finally { rmSync(scratch, { recursive: true, force: true }); }
        const ownerFile = this.deps.env[LAUNCHER_RECORD_ENV]?.trim() || launcherControlFile(record.requestFile, "launcher");
        const finalOwner = readLauncherRecord(ownerFile) ?? (existsSync(ownerFile) ? null : record);
        let finalIntent;
        try { finalIntent = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8")); } catch { /* refused below */ }
        const blockingLaunch = this.deps.quiet?.launchSetupBlocker?.();
        if (!finalOwner || finalOwner.launcher.pid !== record.launcher.pid || finalOwner.launcher.startIdentity !== record.launcher.startIdentity
          || JSON.stringify(this.apply.current) !== preflightBinding || JSON.stringify(finalIntent) !== preflightBinding
          || this.deps.quiet && preflightActivity === null
          || preflightActivity !== quietDispatchVersion(this.deps.quiet, this.deps.now())
          || blockingLaunch || existsSync(record.requestFile))
          return refuse(409, "cannot-restart", blockingLaunch ? launchSetupRefusal(blockingLaunch, this.deps.quiet) : "Stale launcher preflight was refused; accepted custody is retained");
        if (!loads) {
          const previousEntry = this.deps.install ? this.deps.install.entry(record)
            : readFileSync(`/proc/${record.launcher.pid}/cmdline`, "utf8").split("\0").find(arg => arg.endsWith("/bin/cli.mjs"));
          if (!previousEntry || !this.deps.processAlive(record.launcher.pid, record.launcher.startIdentity!))
            return refuse(503, "cannot-restart", "The prior launcher identity changed; update custody is retained");
          const intent = this.apply.current!;
          const detail = "The replacement launcher failed its load check before restart";
          const occupied = this.reserve(record, () => {
            writeDrain(this.drainFile, { id: intent.requestId, target: intent.target, since: intent.startedAt, until: this.deps.now() + DRAIN_LEASE_MS, persistent: true });
            this.apply.patch({ state: "switching", detail });
            this.apply.restoreUntaken(record);
            writeAtomic(launcherControlFile(record.requestFile, "trial"), {
              requestId: intent.requestId, target: intent.target, rollbackPointer: intent.rollbackPointer, previousEntry,
              state: "rolled-back", detail, at: intent.startedAt,
            });
          }, intent.requestId);
          if (occupied) return occupied;
          const file = launcherControlFile(record.requestFile, "recovery");
          // The helper probes the restarted Viewer from outside this unit. Its
          // plan holds no credential: a key this Viewer was given goes into
          // protected launcher custody, and the plan names that custody.
          const root = record.checkout ?? packageRoot(record);
          const environment = this.custodyEnvironment();
          let custody: boolean;
          try { custody = prepareLauncherCredentials(root, environment); }
          catch { return refuse(503, "cannot-restart", "Protected recovery custody is unavailable; update custody is retained"); }
          writeAtomic(file, { requestId: intent.requestId, requestFile: record.requestFile, unit: action.unit, root, custody,
            context: Object.fromEntries(["HOME", "XDG_CONFIG_HOME"].flatMap(name => environment[name] ? [[name, environment[name]]] : [])) });
          const recovery = { file, entry: join(release.dir, "bin", "launcher-relaunch.mjs"), bun: this.deps.bun };
          try {
            if (this.deps.install) this.deps.install.run(action, recovery);
            else runInstallAction(action, undefined, recovery, { root, launcherPid: record.launcher.pid });
          } catch {
            rmSync(file, { force: true });
            return refuse(503, "cannot-restart", "The service recovery was not accepted; update custody is retained");
          }
          // The helper runs outside this service's unit and completes even
          // after this Viewer exits. A surviving caller reads its settlement.
          const deadline = Date.now() + 60_000;
          while (Date.now() < deadline) {
            const settled = JSON.parse(readFileSync(join(this.deps.dir, "apply.json"), "utf8"));
            if (settled.requestId !== intent.requestId) break;
            if (settled.state === "failed" && settled.rolledBack) {
              this.apply.patch(settled); this.changes.emit();
              return refuse(503, "cannot-restart", "The replacement launcher could not load; the verified prior release is serving");
            }
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          // A helper that started has read its plan; one that never did must
          // not find it later.
          rmSync(file, { force: true });
          return refuse(503, "cannot-restart", "Prior release health is not proven; update custody is retained");
        }
        this.apply.patch({ state: "ready" });
        const runner = this.runnerFor(record);
        runner.restore({ ...idleUpdate(CHECKOUT_STEPS), state: "done", target: release.sha, targetShort: release.sha.slice(0, 7), releaseDir: release.dir,
          startedAt: this.apply.current!.startedAt, finishedAt: new Date(this.deps.now()).toISOString(), steps: idleUpdate(CHECKOUT_STEPS).steps.map(step => ({ ...step, state: "done" })) });
        this.saveNow(); intent = this.apply.current;
      }
      if (!intent || intent.state !== "ready") return refuse(409, "cannot-restart", "A launcher apply is already active");
      try {
        await this.takeStateCopies();
        await this.waitForLaunchSetup(intent);
        if (intent.deploymentId) await this.protectedWork?.prepare(intent.deploymentId);
      }
      catch (error) { this.failApply(error); return refuse(409, "cannot-restart", error instanceof Error ? error.message : String(error)); }
      if (this.apply.current?.requestId !== intent.requestId || this.apply.current.state !== "ready") {
        return refuse(409, "cannot-restart", "Update custody changed while waiting for stage launch setup");
      }
      const blockingLaunch = this.deps.quiet?.launchSetupBlocker?.();
      if (blockingLaunch) return refuse(409, "cannot-restart", launchSetupRefusal(blockingLaunch, this.deps.quiet));
      const previousEntry = this.deps.install ? this.deps.install.entry(record)
        : readFileSync(`/proc/${record.launcher.pid}/cmdline`, "utf8").split("\0").find(arg => arg.endsWith("/bin/cli.mjs"));
      if (!previousEntry || !this.deps.processAlive(record.launcher.pid, record.launcher.startIdentity!)) return refuse(409, "cannot-restart", "The launcher identity changed");
      writeAtomic(launcherControlFile(record.requestFile, "trial"), {
        requestId: intent.requestId, target: intent.target, rollbackPointer: intent.rollbackPointer, previousEntry, state: "starting", at: intent.startedAt,
      });
      writeDrain(this.drainFile, { id: intent.requestId, target: intent.target, since: intent.startedAt, until: this.deps.now() + DRAIN_LEASE_MS, persistent: true });
      this.apply.patch({ state: "switching", externalRestart: true });
    }
    try {
      if (this.deps.install) this.deps.install.run(action);
      else {
        const root = record?.checkout ?? (record ? packageRoot(record) : decision.installRoot);
        runInstallAction(action, undefined, undefined, root ? { root, launcherPid: record?.launcher.pid } : undefined);
      }
    } catch (error) {
      if (record && action.id === "restart-service") {
        this.apply.restoreUntaken(record);
        const trialFile = launcherControlFile(record.requestFile, "trial");
        try {
          if (JSON.parse(readFileSync(trialFile, "utf8")).requestId === this.apply.current?.requestId) rmSync(trialFile);
        } catch { /* A handoff that was never accepted may have no trial file. */ }
        this.failApply(error);
      }
      return refuse(503, "cannot-restart", "The user service manager did not accept the action");
    }
    return admission;
  }

  /** This observes custody, never a completed apply's display identity. */
  private checkoutHolder(record: LauncherRecord): CheckoutBusyReceipt | null {
    const answer = (holder: CheckoutBusyReceipt["holder"]): CheckoutBusyReceipt => ({ state: "busy", holder,
      outcome: "not-executed", nextAction: "retry-same-key", waitBudgetMs: DEPLOY_BUSY_WAIT_MS });
    if (this.retaining) return answer({ kind: "retention" });
    record = readLauncherRecord(this.deps.env[LAUNCHER_RECORD_ENV]?.trim() || launcherControlFile(record.requestFile, "launcher")) ?? record;
    const pending = this.pendingRestart ?? this.auto.pending;
    if (pending) return answer({ kind: "restart", role: pending.role, requestId: pending.requestId });
    if (existsSync(record.requestFile)) {
      try {
        const request = JSON.parse(readFileSync(record.requestFile, "utf8"));
        return answer({ kind: "restart", ...(["web", "runtime-host"].includes(request.role) ? { role: request.role } : {}),
          ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}) });
      } catch { return answer({ kind: "restart" }); }
    }
    if (this.runner?.state.state === "running" || managedActive(this.managed)
      || ["building", "ready", "switching"].includes(this.apply.current?.state ?? "")) return answer({ kind: "update",
        ...(this.apply.current && ["building", "ready", "switching"].includes(this.apply.current.state)
          ? { requestId: this.apply.current.requestId, revision: this.apply.current.target } : {}) });
    for (const role of ["web", "runtime-host"] as const) {
      const entry = role === "web" ? record.web : record.runtimeHost;
      if (["starting", "stopping"].includes(entry.state) && entry.pid !== null && entry.startIdentity !== null
        && this.deps.processAlive(entry.pid, entry.startIdentity)) return answer({ kind: "restart", role, ...(entry.requestId ? { requestId: entry.requestId } : {}) });
    }
    return null;
  }

  private async waitForCheckoutHolder(record: LauncherRecord): Promise<CheckoutBusyReceipt | null> {
    const deadline = performance.now() + DEPLOY_BUSY_WAIT_MS;
    let holder = this.checkoutHolder(record);
    while (holder && performance.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - performance.now()))));
      holder = this.checkoutHolder(record);
    }
    return holder;
  }

  async deployRevision(request: ViewerDeploymentRequest, authorize?: () => void): Promise<CheckoutDeployResult> {
    const requestedRevision = request.trackedRevision ?? request.ref ?? request.revision;
    const deadlineAt = Date.now() + DEPLOY_ADMISSION_WAIT_MS;
    let attempt = 0;
    const settled = await checkoutAdmission(this.deps.dir, request, authorize, generation => { attempt = generation; return null; });
    if (settled) return settled;
    const busyHolderSettled = Symbol("busy-holder-settled");
    const finishBusy = (record: LauncherRecord): Promise<CheckoutBusyReceipt | ViewerDeploymentReceipt | typeof busyHolderSettled> => checkoutAdmission(
      this.deps.dir, request, authorize, () => {
        const deployment = checkoutDeployments(this.deps.dir).find(row => !row.terminal);
        if (deployment) return { state: "busy", deploymentId: deployment.deploymentId, revision: deployment.revision };
        return this.checkoutHolder(record) ?? busyHolderSettled;
      }, { attempt, retireOnBusy: true, deadlineAt },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ViewerDeploymentReceipt>((resolve, reject) => {
      // Arm the absolute budget before invoking any admission callback: a
      // synchronous green or health adapter can stall this event loop.
      timer = setTimeout(() => {
        void checkoutAdmission(this.deps.dir, { ...request, reconcileOnly: true }, authorize,
          (): never => { throw new Error("Reconciliation cannot admit a deployment"); }, { attempt }).then(resolve, reject);
      }, Math.max(0, deadlineAt - Date.now()));
    });
    // Serialize target resolution with admission so two exact requests cannot build together.
    const preceding = this.deploying;
    const run: () => Promise<CheckoutDeployResult> = async () => {
      if (preceding) await preceding.catch(() => {});
      authorize?.();
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(request.idempotencyKey)) throw new Error("Invalid deployment idempotency key");
      const previous = checkoutDeploymentByIdempotencyKey(this.deps.dir, request.idempotencyKey);
      if (previous) {
        if (previous.requestedRevision !== requestedRevision
          || (request.approvedRevision !== undefined && previous.revision !== request.approvedRevision)) throw new Error("idempotency-conflict");
        return { state: "accepted" as const, deploymentId: previous.deploymentId, revision: previous.revision, replayed: true };
      }
      const decision = await this.decide();
      const record = decision.record;
      const action = await this.actionFor(decision);
      if (!record || (!record.launcher.relaunch && action?.id !== "restart-service" && !(action?.id === "update-first" && (this.deps.install?.unit ? this.deps.install.unit(record) : launcherService(record.launcher.pid, record.checkout ?? packageRoot(record))))))
        return { state: "action-required" as const, code: "self-update-action-required" as const, action, error: "Restore or upgrade launcher supervision using the install action" };
      await this.snapshot();
      authorize?.();
      const joinDeployment = (current: ViewerDeploymentStatus) => {
        const idempotencyKeys = [...new Set([...(current.idempotencyKeys ?? []), request.idempotencyKey])];
        const idempotencyRequests = [...(current.idempotencyRequests ?? []).filter(row => row.idempotencyKey !== request.idempotencyKey),
          { idempotencyKey: request.idempotencyKey, requestedRevision: requestedRevision! }];
        saveCheckoutDeployment(this.deps.dir, { ...current, idempotencyKeys, idempotencyRequests });
        return { state: "accepted" as const, deploymentId: current.deploymentId, revision: current.revision, replayed: false };
      };
      let target = (request.trackedRevision ?? request.revision)?.toLowerCase() ?? "";
      const tracked = request.trackedRevision !== undefined || isRevisionPrefix(target);
      if (tracked) {
        const repo = record.checkout ?? await this.deps.prepareCheckRepo();
        target = await resolveTrackedRevision(repo, this.deps.remote, this.deps.branch, target);
        assertApprovedRevision(request.approvedRevision, target);
        authorize?.();
      }
      const active = checkoutDeployments(this.deps.dir).find(row => !row.terminal);
      if (active) {
        if (active.revision === target) {
          const joinTarget = checkoutDeployments(this.deps.dir).find(row => row.deploymentId === active.deploymentId);
          if (joinTarget && joinTarget.revision === target) {
            return checkoutAdmission(this.deps.dir, request, authorize, () => {
              // Admission may wait for another process. Preserve its latest
              // phase and joins rather than writing the pre-lock snapshot.
              const current = checkoutDeployments(this.deps.dir).find(row => row.deploymentId === active.deploymentId);
              if (!current || current.revision !== target) throw new Error("The deployment changed during admission");
              return joinDeployment(current);
            }, { attempt, deadlineAt });
          }
        }
        const settledBusy = await finishBusy(record);
        return settledBusy === busyHolderSettled ? run() : settledBusy;
      }
      const holder = await this.waitForCheckoutHolder(record);
      authorize?.();
      if (holder) {
        const settledBusy = await finishBusy(record);
        return settledBusy === busyHolderSettled ? run() : settledBusy;
      }
      if (request.ref) {
        const resolved = await runGit(["ls-remote", this.deps.remote, request.ref], record.checkout ?? this.deps.dir);
        if (resolved.code !== 0) throw new Error(firstError(resolved.stderr) || `git ls-remote exited with ${resolved.code}`);
        const advertised = resolved.stdout.trim();
        if (!advertised) throw new DeploymentRevisionRefused("The requested revision was not found on the tracked branch");
        target = advertised.split(/\s/)[0]!;
        if (!/^[a-f0-9]{40}$/.test(target)) throw new Error("git ls-remote returned an invalid commit SHA");
      }
      if (!/^[a-f0-9]{40}$/.test(target)) throw new DeploymentRevisionRefused("The requested revision was not found on the tracked branch");
      let revision: Revision;
      if (record.checkout) {
        if (!tracked && !await targetOnCurrentBranch(record.checkout, this.deps.remote, this.deps.branch, target)) throw new DeploymentRevisionRefused("The requested revision was not found on the tracked branch");
        revision = await this.deps.describe(record.checkout, target);
      } else {
        revision = await registryRevision();
        if (revision.sha !== target) throw new DeploymentRevisionRefused("The requested revision has no published package; deploy its published revision");
      }
      const observedGreen = await this.installRevisionGreen(record, target, "exact-deploy");
      // Running CI remains pending after the automatic check-wait budget expires.
      const green: GreenVerdict = observedGreen.state === "checks-timeout" ? { ...observedGreen, state: "pending" } : observedGreen;
      if (green.state !== "green") return checkoutAdmission(this.deps.dir, request, authorize, () => ({ state: "refused" as const, revision: target, code: "deploy_not_green" as const,
        outcome: "not-executed" as const, evidence: "not-admitted" as const, nextAction: "retry-same-key" as const, retryable: true as const, green,
        error: `The requested revision is not green (${green.state})${green.checks?.length ? `: ${green.checks.join(", ")}` : green.detail ? `: ${green.detail}` : ""}. Retry the same key once checks are green.` }), { attempt, refuse: true, deadlineAt });
      const health = await this.deps.hostHealth().catch(() => null);
      const current = await this.decide();
      if (current.record?.launcher.pid !== record.launcher.pid || current.record.launcher.startIdentity !== record.launcher.startIdentity) throw new Error("The launcher changed during deployment admission");
      // Target, green checks and launcher observation can all wait. Authority
      // belongs to the attributable request at admission, after those waits.
      const lateHolder = await this.waitForCheckoutHolder(current.record!);
      authorize?.();
      if (lateHolder) {
        const settledBusy = await finishBusy(current.record!);
        return settledBusy === busyHolderSettled ? run() : settledBusy;
      }
      const admit = () => checkoutAdmission(this.deps.dir, request, authorize, () => {
        const admitted = checkoutDeployments(this.deps.dir).find(row => !row.terminal);
        if (admitted) return admitted.revision.toLowerCase() === target.toLowerCase() ? joinDeployment(admitted)
          : { state: "busy" as const, deploymentId: admitted.deploymentId, revision: admitted.revision };
        const occupied = this.checkoutHolder(current.record!);
        if (occupied) return occupied;
        const reservation = this.reserve(record, () => {});
        if (reservation && !reservation.ok) {
          if (reservation.code.startsWith("busy-")) return this.checkoutHolder(current.record!) ?? { state: "busy" as const,
            holder: { kind: "update" as const }, outcome: "not-executed" as const, nextAction: "retry-same-key" as const, waitBudgetMs: DEPLOY_BUSY_WAIT_MS };
          throw new Error(reservation.error);
        }
        const serving = current.record!;
        const alreadyServing = serving.launcher.state === "healthy" && !serving.launcher.error && serving.launcher.revision === target
          && serving.web.state === "healthy" && serving.runtimeHost.state === "healthy"
          && serving.web.revision === target.slice(0, 7) && serving.runtimeHost.revision === target.slice(0, 7)
          && serving.web.pid !== null && serving.web.startIdentity !== null && this.deps.processAlive(serving.web.pid, serving.web.startIdentity)
          && runtimeHostMatches(serving.runtimeHost, health, this.deps.processAlive, this.deps.processIdentity);
        const deploymentId = `checkout-${randomUUID()}`;
        const at = new Date(this.deps.now()).toISOString();
        saveCheckoutDeployment(this.deps.dir, { deploymentId, idempotencyKey: request.idempotencyKey, requestedRevision: requestedRevision ?? target, revision: target,
          phase: alreadyServing ? "succeeded" : "admitted", terminal: alreadyServing, candidate: null, previous: null, mcpRuntime: { candidate: null, previous: null, publications: [], health: [] },
          health: [], error: null, ...(alreadyServing && this.protectedWork ? { protectedWork: this.protectedWork.capture(deploymentId, "no-restart") } : {}),
          ...(alreadyServing ? { servingProgress: "Already serving the requested revision; nothing was restarted." } : {}),
          owner: { pid: record.launcher.pid, startIdentity: record.launcher.startIdentity }, createdAt: at, updatedAt: at, revisionNumber: 1 });
        try { if (!alreadyServing) {
          const started = this.startCheckout(record, revision, "seat", deploymentId);
          if (!started.ok) throw new Error(started.error);
        } }
        catch (error) {
          const row = checkoutDeployments(this.deps.dir).find(row => row.deploymentId === deploymentId)!;
          saveCheckoutDeployment(this.deps.dir, { ...row, phase: "failed", terminal: true, error: error instanceof Error ? error.message : String(error), updatedAt: new Date(this.deps.now()).toISOString(), revisionNumber: row.revisionNumber + 1 });
          throw error;
        }
        return { state: "accepted" as const, deploymentId, revision: target, replayed: false };
      }, { attempt, retireOnBusy: "deployment", deadlineAt });
      for (;;) {
        const receipt = await admit();
        if (receipt.state !== "busy" || !("holder" in receipt)) return receipt;
        // A transient holder can appear while the admission lock waits.
        // Release that lock before waiting, under this request's outer budget.
        const holder = await this.waitForCheckoutHolder(current.record!);
        authorize?.();
        if (holder) {
          const settledBusy = await finishBusy(current.record!);
          if (settledBusy !== busyHolderSettled) return settledBusy;
        }
      }
    };
    const running = run().catch(async error => {
      if (!(error instanceof DeploymentRevisionRefused)) throw error;
      // A peer can admit while Git reads the branch. Replay its receipt, or
      // close this key under the admission lock before reporting a refusal.
      return checkoutAdmission(this.deps.dir, { ...request, reconcileOnly: true }, authorize,
        (): never => { throw new Error("Reconciliation cannot admit a deployment"); }, { attempt, closeError: error });
    });
    const bounded = Promise.race([running, timeout]);
    this.deploying = bounded;
    try { return await bounded; } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.deploying === bounded) this.deploying = null;
    }
  }

  private async deploy(target: Revision, clientKey: string, trigger: "operator" | "auto" = "operator"): Promise<DeploymentResult> {
    if (managedActive(this.managed)) return busy("update");
    let record: ManagedRecord;
    try {
      record = await requestManagedUpdate(target, clientKey, this.deps.requestDeployment, this.deps.now, trigger);
    } catch (error) {
      if (error instanceof DeploymentBusyError) return refuse(409, "deployment-busy", error.message);
      const detail = error instanceof Error ? error.message : undefined;
      return { ...refuse(503, "deployment-refused", "The runtime host did not take the deployment", detail),
        ...(isRuntimeHostTransportFailure(error) ? { deliveryUncertain: true } : {}) };
    }
    this.managed = record;
    this.saveManaged();
    this.refreshDrain();
    this.watchDeployment();
    this.changes.emit();
    return { ok: true };
  }

  private afterUpdate(): void {
    const state = this.runner?.state;
    if (state?.target && state.trigger) {
      const result = state.state;
      if (result === "done" || result === "failed") {
        appendHistory(this.historyFile, { at: new Date(this.deps.now()).toISOString(), by: state.trigger, kind: "build", target: state.target, from: null, outcome: result === "done" ? "done" : "failed", detail: result === "failed" ? JSON.stringify(state.steps.find((step) => step.state === "failed")?.failure ?? null) : undefined });
        if (state.trigger === "auto" && result === "failed") {
          const failure = state.steps.find((step) => step.state === "failed")?.failure;
          if (failure && !["remote-moved", "memory", "interrupted"].includes(failure.kind)) {
            const step = state.steps.find((entry) => entry.state === "failed")?.name ?? "build";
            const reason = failure.kind === "timeout" ? `${step} exceeded ${failure.minutes} min`
              : failure.kind === "exit" ? `${step} exited with code ${failure.code}`
              : failure.kind === "error" ? `${step}: ${failure.text}`
              : `${step} failed (${failure.kind})`;
            this.auto = { ...this.auto, enabled: false, off: { at: new Date(this.deps.now()).toISOString(), target: state.target, stage: "build", reason } };
            this.saveAuto();
          }
        }
      }
    }
    this.saveNow();
    if ((this.runner?.state.state === "done" && this.runner.state.trigger === "auto") || (this.runner?.state.state === "failed" && ["remote-moved", "memory", "interrupted"].includes(this.runner.state.steps.find((step) => step.state === "failed")?.failure?.kind ?? ""))) void this.check();
    this.changes.emit();
    if (this.autoEnabled) void this.autoTick();
  }

  async restart(role: LauncherRole): Promise<ActionResult> {
    const decision = await this.decide();
    if ((decision.mode !== "checkout" && decision.mode !== "package") || !decision.record) {
      return decision.mode === "managed"
        ? refuse(409, "managed-restart", "A managed install restarts its processes through a deployment")
        : refuse(409, "cannot-restart", "This install cannot restart its processes");
    }
    if (decision.record.launcher.relaunch !== 1 && (decision.supervision === "adopted" || this.deps.env.LLV_TOKEN))
      return refuse(409, "cannot-restart", "Upgrade the launcher using the install action first");
    const snapshot = await this.snapshot();
    if (snapshot.busy) return busy(snapshot.busy);
    // A restarted process starts the published release. When that is another
    // one than it serves now, the restart is a release switch.
    const serving = role === "web" ? snapshot.serving.web : snapshot.serving.runtimeHost;
    if (snapshot.installed.sha && serving?.sha !== snapshot.installed.sha && serving?.short !== snapshot.installed.short) {
      try { await this.takeStateCopies(); }
      catch (error) { return refuse(409, "cannot-restart", error instanceof Error ? error.message : String(error)); }
      const fresh = await this.snapshot();
      if (fresh.busy) return busy(fresh.busy);
    }
    const occupied = this.reserve(decision.record, () => {
      const requestId = this.deps.requestRestart(decision.record!, role);
      this.pendingRestart = { role, requestId, at: this.deps.now(), from: role === "web" ? decision.record!.web.revision : decision.record!.runtimeHost.revision, target: snapshot.installed.sha };
    });
    if (occupied) return occupied;
    this.saveNow();
    this.changes.emit();
    return { ok: true };
  }

  /* ---------- the snapshot ---------- */

  /* A revision the repository cannot describe yet (the managed check
     repository before its first fetch) is not asked about again on every
     snapshot: the answer is held for a while, and a finished check, which
     may have brought the objects, clears it. */
  private async describe(repo: string, sha: string): Promise<Revision> {
    const known = this.described.get(sha);
    if (known) return known;
    const unknown = { ...UNKNOWN_REVISION, sha, short: shortSha(sha) };
    const heldUntil = this.undescribable.get(sha);
    if (heldUntil !== undefined && this.deps.now() < heldUntil) return unknown;
    try {
      const revision = await this.deps.describe(repo, sha);
      this.described.set(sha, revision);
      this.undescribable.delete(sha);
      return revision;
    } catch {
      this.undescribable.set(sha, this.deps.now() + UNDESCRIBABLE_HOLD_MS);
      return unknown;
    }
  }

  private async describeShort(repo: string | null, short: string | null): Promise<Revision | null> {
    if (!short) return null;
    for (const revision of this.described.values()) if (revision.short === short) return revision;
    if (repo) {
      try { return await this.describe(repo, short); } catch { /* falls through */ }
    }
    return { ...UNKNOWN_REVISION, short };
  }

  private displayedManaged(): ManagedRecord | null {
    // The ledger head resolves deployments admitted at the same instant too.
    return this.observedManaged && (!this.managed || Date.parse(this.observedManaged.requestedAt) >= Date.parse(this.managed.requestedAt))
      ? this.observedManaged : this.managed;
  }

  private invalidateComparison(): void {
    this.comparisonEpoch += 1;
    this.recheckPending = true;
    if (!this.stopped && !this.checking && !this.comparisonRefreshTimer) {
      this.comparisonRefreshTimer = setTimeout(() => {
        this.comparisonRefreshTimer = null;
        void this.check();
      }, 0);
      this.comparisonRefreshTimer.unref?.();
    }
  }

  /** Single flight, bounded ledger observation; custody remains in managed.json. */
  refreshManaged(force = false): Promise<void> {
    if (this.managedRefresh) return this.managedRefresh;
    const work = this.refreshManagedOnce(force).finally(() => { this.managedRefresh = null; });
    this.managedRefresh = work;
    return work;
  }

  private async refreshManagedOnce(force: boolean): Promise<void> {
    if (this.deps.latestDeployments && (force || this.deps.now() - this.ledgerReadAt >= DEPLOYMENT_WATCH_MS)) {
      this.ledgerReadAt = this.deps.now();
      try {
        const head = (await this.deps.latestDeployments()).deployments[0];
        const id = head?.deploymentId;
        if (id && id !== this.managed?.deploymentId) {
          const status = await this.deps.readDeployment(id);
          if (status && (!this.observedManaged || Date.parse(status.createdAt) >= Date.parse(this.observedManaged.requestedAt))) {
            const before = this.displayedManaged();
            const base: ManagedRecord = {
              deploymentId: id, idempotencyKey: status.idempotencyKey, target: status.revision,
              targetShort: shortSha(status.revision), targetVersion: null, requestedAt: status.createdAt,
              observed: {}, lastStep: null, finishedAt: null, phase: status.phase, error: status.error, servingProgress: status.servingProgress ?? null,
            };
            const legacy = normalizeLegacyArtifactWait(Object.assign(base, {
              artifactWait: (status as unknown as { artifactWait?: { detail?: unknown; since?: unknown } }).artifactWait,
            }));
            this.observedManaged = legacy.phase === "failed" && (status.phase as string) === "waiting-for-artifact"
              ? legacy : observeDeployment(base, status);
            const after = this.displayedManaged();
            if (after?.deploymentId !== before?.deploymentId || after?.phase !== before?.phase) {
              this.changes.emit();
              if (after && !managedActive(after)) this.invalidateComparison();
            }
          }
        }
      } catch { /* A host handover leaves the last observation intact. */ }
    }
    if (!managedActive(this.managed)) {
      if (this.managedNeedsSave) this.saveManaged();
      return;
    }
    try {
      const status = await this.deps.readDeployment(this.managed!.deploymentId);
      const next = status ? observeDeployment(this.managed!, status) : observeMissing(this.managed!, this.deps.now());
      if (JSON.stringify(next) !== JSON.stringify(this.managed)) {
        this.managed = next;
        this.managedNeedsSave = true;
        this.changes.emit();
        if (!managedActive(next)) this.invalidateComparison();
      }
    } catch {
      /* The web process is replaced mid-deployment; the next one reads on. */
    }
    if (this.managedNeedsSave) this.saveManaged();
    this.finishManagedAuto();
  }

  active(): boolean {
    return this.retaining || this.checking !== null || (this.runner?.state.state === "running") || managedActive(this.managed) || this.pendingRestart !== null;
  }

  /** The installation as it is now, without the work in progress: what every
      decision inside the service reads before it asks `probeQuiet` itself. */
  async snapshot(): Promise<Snapshot> {
    return this.buildSnapshot();
  }

  /**
   * What the Update surface shows (#2594): the installation at once, with the
   * work in progress as the last observational reading saw it. That reading
   * is never awaited here; one runs at a time and every reader shares it, and
   * until one lands the work is `pending`, never zero. It is display only:
   * no mutation reads it.
   */
  async observe(): Promise<Snapshot> {
    const snapshot = await this.snapshot();
    if (!this.deps.quiet) return snapshot;
    this.observedWork ??= new ObservedWork(this.deps.quiet, () => this.deps.now(), () => this.changes.emit(),
      undefined, undefined, this.deps.observedReads);
    const { evidence, resumeWork } = this.observedWork.observe(snapshot);
    return { ...snapshot, workEvidence: evidence, ...(resumeWork ? { resumeWork } : {}) };
  }

  /** The observational reading in flight, if any; tests wait on it. */
  workSettled(): Promise<void> {
    return this.observedWork?.settled() ?? Promise.resolve();
  }

  /**
   * A check answers for the revision that was installed when it ran. When a
   * deployment outside this dialog, or one a previous web process watched,
   * has since installed the very target that check found, its "N commits
   * behind" names a distance nothing serves any more, and the next poll can be
   * an hour away. The check's own answer for that revision is "equal", so it
   * reads so from here on, for the dialog and for the automatic path alike.
   * Only once the web AND the runtime host both serve it, each confirmed by
   * this read: an installed pointer one process has not reached yet, or a
   * process that does not answer as the one the launcher recorded (whose
   * revision is then only what the launcher last wrote), is an update still
   * on its way, and its badge stays.
   */
  private reconcileCheck(snapshot: Pick<Snapshot, "installed" | "serving" | "processes">): void {
    const { check, available } = this.slice;
    const target = available?.sha;
    if (!target || snapshot.installed.sha !== target || check.state !== "update-available") return;
    const confirmed = (view: ProcessView) => view.state === "healthy" && view.lastHealthOk === true;
    if (!confirmed(snapshot.processes.web) || !confirmed(snapshot.processes.runtimeHost)) return;
    const serves = (revision: Revision | null) => !!revision && (revision.sha === target || (!!revision.short && revision.short === shortSha(target)));
    if (!serves(snapshot.serving.web) || !serves(snapshot.serving.runtimeHost)) return;
    this.slice = { installed: available, available: null,
      ...(this.slice.managed ? { managed: { selection: { state: "up-to-date" }, delta: null, behind: 0 } } : {}),
      check: { ...check, state: "up-to-date", relation: "equal", ahead: 0, behind: 0, delta: null } };
    this.saveNow();
  }

  private async buildSnapshot(replayAuto?: AutoState): Promise<Snapshot> {
    const decision = await this.decide();
    const now = this.deps.now();
    const base = {
      action: await this.actionFor(decision),
      mode: decision.mode,
      unsupportedReason: decision.reason,
      available: this.slice.available,
      check: this.slice.check,
      meta: {
        branch: this.deps.branch,
        remote: this.deps.remote,
        checkout: decision.record?.checkout ?? null,
        pollMinutes: this.deps.pollMinutes,
        serverTime: new Date(now).toISOString(),
        launcherRevision: decision.record?.launcher.revision ?? null,
        maintenanceRestart: !!decision.record && (decision.record.launcher.relaunch === 1
          || decision.supervision !== "adopted" && !this.deps.env.LLV_TOKEN),
      },
    };
    const snapshot: Snapshot = (decision.mode === "checkout" || decision.mode === "package") && decision.record ? { ...base, ...await this.checkoutPart(decision.record, now) }
      : decision.mode === "managed" ? { ...base, ...await this.managedPart(now) } : {
      ...base,
      installed: this.slice.installed ?? UNKNOWN_REVISION,
      serving: { web: null, runtimeHost: null },
      update: idleUpdate(CHECKOUT_STEPS),
      processes: { web: { ...stoppedProcess(), tail: [] }, runtimeHost: { ...stoppedProcess(), tail: [] } },
      busy: null,
    };
    // A packaged install names its revisions by registry version; the two
    // modes compared here name both sides by the same full git SHA.
    if (snapshot.mode === "managed" || snapshot.mode === "checkout") {
      this.reconcileCheck(snapshot);
      snapshot.available = this.slice.available;
      snapshot.check = this.slice.check;
    }
    if (snapshot.mode === "managed") {
      this.finishManagedAuto(snapshot);
      const managed = this.slice.managed;
      if (managed) snapshot.managedUpdate = { ...managed.selection, delta: managed.delta, behind: managed.behind };
    }
    // Ordinary reads use the controller state after awaited deployment
    // refreshes. Receipt snapshots pass replayAuto to preserve their original
    // immutable response across later changes.
    const auto = replayAuto ?? this.auto;
    snapshot.auto = await this.autoView(decision, snapshot, auto);
    snapshot.selfUpdateDisabled = this.disabledByAdmin;
    if (!this.disabledByAdmin) {
      try {
        const view = updateAgentView(this.deps.dir, snapshot, this.deps.updateAgent ?? productionUpdateAgentPorts);
        if (view) snapshot.updateAgent = view;
      } catch { /* Launch admission reports unreadable saved custody. */ }
    }
    snapshot.history = readHistory(this.historyFile);
    snapshot.meta.pollMinutes = snapshot.auto.enabled ? 15 : this.deps.pollMinutes;
    return snapshot;
  }

  private async checkoutPart(record: LauncherRecord, now: number): Promise<Omit<Snapshot, "mode" | "unsupportedReason" | "available" | "check" | "meta">> {
    const runner = this.runnerFor(record);
    if (this.recoverReadyApply && !this.disabledByAdmin) {
      this.recoverReadyApply = false;
      const intent = this.apply.current;
      if (intent?.state === "ready" && record.launcher.pid === intent.launcherPid && record.launcher.startIdentity === intent.launcherIdentity
        && (!intent.externalRestart || (await installAction({ mode: record.checkout ? "checkout" : "package", record, reason: null }))?.id === "restart-service")) {
        try {
          if (intent.trigger === "auto") {
            if (!intent.autoGateId || activeRestartGate(restartGateFile(record.requestFile), this.deps.now()) !== intent.autoGateId) {
              this.apply.restoreUntaken(record); this.apply.patch({ state: "failed", admissionRefused: true, detail: "The automatic admission expired during recovery" });
            } else if (this.deps.quiet?.launchSetupBlocker?.()) {
              this.recoverReadyApply = true;
            } else {
              const occupied = this.reserve(record, () => this.apply.send(record, intent.autoGateId), intent.requestId);
              if (occupied) throw new StaleApplyDispatch(occupied.ok ? "Apply reservation failed" : occupied.error);
            }
          } else await this.applyBuilt();
        } catch (error) { this.failApply(error); }
      }
    }
    let installed: Revision;
    if (record.checkout) {
      const pointer = await new ReleasePointer(record.releasePointer, record.checkout).current();
      installed = pointer.sha ? await this.describe(record.checkout, pointer.sha) : (this.slice.installed ?? UNKNOWN_REVISION);
    } else {
      const pointer = await new ReleasePointer(record.releasePointer, packageRoot(record)).current();
      const version = packageVersion(pointer.dir);
      installed = pointer.sha ? { version, sha: pointer.sha, short: pointer.sha.slice(0, 7), date: "" }
        : this.slice.installed?.version === version ? this.slice.installed : { ...UNKNOWN_REVISION, version };
      if (installed.sha) this.described.set(installed.sha, installed);
    }
    let health: RuntimeHostHealth | null = null;
    let healthError: string | null = null;
    try { health = await this.deps.hostHealth(); } catch (error) { healthError = error instanceof Error ? error.message : String(error); }
    const hostHealthy = runtimeHostMatches(record.runtimeHost, health, this.deps.processAlive, this.deps.processIdentity)
      && record.web.pid !== null && record.web.startIdentity !== null && this.deps.processAlive(record.web.pid, record.web.startIdentity);
    const settled = this.apply.observe(record, hostHealthy, now);
    if (this.recoverReadyApply && this.disabledByAdmin && (settled === "done" || settled === "failed")) this.recoverReadyApply = false;
    if (this.recoverReadyApply && this.disabledByAdmin && this.apply.cancelSuppressedReady(
      record, "The administrator disabled built-in updates before this apply was handed to the launcher", hostHealthy,
    )) this.recoverReadyApply = false;
    if (settled) {
      const intent = this.apply.current!;
      appendHistory(this.historyFile, { at: new Date(now).toISOString(), by: intent.trigger, kind: "apply", target: intent.target, from: null,
        outcome: intent.rolledBack ? "fell-back" : settled, detail: intent.detail });
      if (intent.trigger === "auto" && settled === "failed") this.finishFailedApply();
      // The handoff this apply owned is verified or rolled back. Its launcher
      // holds the settings in memory; the key leaves the disk.
      releaseLauncherCredentials(record.checkout ?? packageRoot(record), this.custodyEnvironment());
      if (settled === "done" && !intent.rolledBack) await this.retain(record);
    }
    const at = new Date(now).toISOString();

    const fromRecord = (entry: LauncherProcess, extra: Partial<ProcessStatus>): ProcessView => {
      const status: ProcessView = {
        ...stoppedProcess(),
        state: entry.state,
        pid: entry.pid,
        startedAt: entry.startedAt,
        revision: entry.revision,
        error: entry.error,
        tail: [],
        ...extra,
      };
      const gone = entry.pid !== null && entry.startIdentity !== null && !this.deps.processAlive(entry.pid, entry.startIdentity);
      if (gone && (entry.state === "healthy" || entry.state === "starting")) {
        return { ...status, pid: null, state: "failed", error: entry.error ?? { kind: "gone", pid: entry.pid! }, lastHealthOk: false, lastHealthAt: at };
      }
      /* A failed launch names no live process: its card offers a start. */
      if (gone && entry.state === "failed") return { ...status, pid: null };
      return status;
    };
    const web = fromRecord(record.web, {
      port: record.port,
      ...(record.web.pid === this.deps.web.pid ? { lastHealthAt: at, lastHealthOk: true } : {}),
    });
    let host = fromRecord(record.runtimeHost, { socket: record.socket });
    if (host.state === "healthy") {
      if (runtimeHostMatches(record.runtimeHost, health, this.deps.processAlive, this.deps.processIdentity)) host = { ...host, lastHealthAt: at, lastHealthOk: true };
      else host = { ...host, state: "failed", lastHealthAt: at, lastHealthOk: false, error: { kind: "message", text: healthError ?? (health ? "Runtime host health identity does not match the launcher" : "Runtime host health is unavailable") } };
    }

    /* Busy follows what the processes are, after the PID check: a "starting"
       entry whose PID is gone is a launch that failed, which blocks nothing,
       and the surface offers to start it again. */
    const moving = (view: ProcessView) => view.state === "stopping" || view.state === "starting";
    let busy: Busy = this.retaining || runner.state.state === "running" ? "update" : null;
    if (!busy && moving(web)) busy = "restart-web";
    if (!busy && moving(host)) busy = "restart-runtime-host";
    const pending = this.pendingRestart;
    if (pending) {
      const entry = pending.role === "web" ? record.web : record.runtimeHost;
      const settled = entry.requestId === pending.requestId && !moving(pending.role === "web" ? web : host);
      if (settled || now - pending.at > PENDING_RESTART_MS) {
        if (settled) appendHistory(this.historyFile, { at, by: "operator", kind: pending.role === "web" ? "restart-web" : "restart-host", target: pending.target, from: pending.from,
          outcome: entry.error?.kind === "fell-back" ? "fell-back" : entry.state === "healthy" ? "done" : "failed", detail: entry.error?.kind === "fell-back" ? entry.error.detail : undefined });
        this.pendingRestart = null;
        this.saveNow();
      }
      else busy = busy ?? (pending.role === "web" ? "restart-web" : "restart-runtime-host");
    }
    const intent = this.apply.current;
    const applyState = intent && intent.target === runner.state.target ? intent : null;
    const update = applyState ? { ...runner.state,
      state: applyState.state === "switching" ? "running" as const : applyState.state === "failed" ? "failed" as const : applyState.state === "done" ? "done" as const : runner.state.state,
      rolledBack: applyState.rolledBack,
      attemptId: applyState.requestId,
      deploymentId: applyState.deploymentId ?? runner.state.deploymentId,
      steps: [...runner.state.steps, { name: "switch" as const, state: applyState.state === "done" ? "done" as const : applyState.state === "failed" ? "failed" as const : applyState.state === "switching" ? "running" as const : "pending" as const,
        startedAt: applyState.startedAt, durationMs: null, exitCode: null, tail: [], failure: applyState.detail ? { kind: "error" as const, text: applyState.detail } : null }],
    } : runner.state;
    if (applyState?.state === "switching") busy = "update";
    return {
      installed,
      serving: {
        web: web.pid !== null ? await this.describeShort(record.checkout, web.revision) : null,
        runtimeHost: host.pid !== null ? await this.describeShort(record.checkout, host.revision) : null,
      },
      update,
      processes: { web, runtimeHost: host },
      busy,
    };
  }

  private async managedPart(now: number): Promise<Omit<Snapshot, "mode" | "unsupportedReason" | "available" | "check" | "meta">> {
    await this.refreshManaged();
    let repo: string | null = null;
    try { repo = await this.deps.prepareCheckRepo(); } catch { repo = null; }
    const webRevision = this.deps.web.revision;
    const installed = webRevision
      ? (repo ? await this.describe(repo, webRevision) : { ...UNKNOWN_REVISION, sha: webRevision, short: shortSha(webRevision) })
      : UNKNOWN_REVISION;
    const displayed = this.displayedManaged();
    const update = displayed ? managedUpdateState(displayed, now) : idleUpdate(MANAGED_STEPS);
    const running = (name: string) => update.state === "running" && update.steps.some((step) => step.name === name && step.state === "running");
    const at = new Date(now).toISOString();

    const web: ProcessView = {
      ...stoppedProcess(),
      state: running("promote") ? "starting" : "healthy",
      pid: this.deps.web.pid,
      port: this.deps.web.port,
      startedAt: this.deps.web.startedAt,
      lastHealthAt: at,
      lastHealthOk: true,
      revision: this.deps.web.revision ? shortSha(this.deps.web.revision) : null,
      tail: [],
    };
    let host: ProcessView;
    let hostRevision: string | null = null;
    try {
      const health = await this.deps.hostHealth();
      hostRevision = health?.generation?.revision ?? null;
      const revision = hostRevision ? shortSha(hostRevision) : null;
      host = health
        ? { ...stoppedProcess(), state: running("handoff") ? "starting" : "healthy", pid: health.pid, lastHealthAt: at, lastHealthOk: true, revision, tail: [] }
        : { ...stoppedProcess(), state: "failed", error: { kind: "no-answer" }, tail: [] };
    } catch (error) {
      host = { ...stoppedProcess(), state: running("handoff") ? "starting" : "failed", lastHealthAt: at, lastHealthOk: false, error: { kind: "message", text: error instanceof Error ? error.message : String(error) }, tail: [] };
    }
    const identity = JSON.stringify([this.deps.web.revision ?? null, hostRevision]);
    if (this.deps.web.revision && hostRevision && this.servingIdentity !== identity) {
      const changed = this.servingIdentity !== null || Boolean(this.slice.installed && this.slice.installed.sha !== this.deps.web.revision);
      this.servingIdentity = identity;
      if (changed) this.invalidateComparison();
    }
    const observedRevision = (sha: string | null | undefined) => sha
      ? repo ? this.describe(repo, sha) : Promise.resolve({ ...UNKNOWN_REVISION, sha, short: shortSha(sha) }) : Promise.resolve(null);
    return {
      installed,
      serving: {
        web: await observedRevision(this.deps.web.revision),
        runtimeHost: await observedRevision(hostRevision),
      },
      update,
      ...(displayed !== this.managed && this.managed ? { previousAttempt: managedUpdateState(this.managed, now) } : {}),
      processes: { web, runtimeHost: host },
      busy: managedActive(displayed) ? "update" : null,
    };
  }

  stop(): void {
    this.protectedWork?.stop();
    this.stopPressureSweep?.(); this.stopPressureSweep = undefined;
    this.stopCleanerSweep?.(); this.stopCleanerSweep = undefined;
    this.stopped = true;
    this.retentionAbort?.abort();
    if (this.comparisonRefreshTimer) clearTimeout(this.comparisonRefreshTimer);
    this.comparisonRefreshTimer = null;
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
    if (this.deploymentWatch) clearInterval(this.deploymentWatch);
    this.deploymentWatch = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.pollTimer = null;
    this.saveTimer = null;
  }
}
