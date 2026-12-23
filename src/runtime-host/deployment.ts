import fs from "node:fs";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { procBackend } from "@/lib/proc";
import {
  assertApprovedRevision,
  DeploymentRevisionRefused,
  isCanonicalBranchRef,
  isExactRevision,
  isRevisionPrefix,
  REQUESTED_REVISION_REFUSAL,
} from "@/lib/runtime/canonicalRevision";
import type {
  ViewerDeploymentOwner,
  ViewerDeploymentReceipt,
  ViewerDeploymentRequest,
  ViewerDeploymentStatus,
  ViewerHealthEvidence,
  ViewerMcpRuntimeIdentity,
  ViewerMcpRuntimePublicationEvidence,
  ViewerMcpRuntimeReconciliation,
  ViewerReleaseIdentity,
  ViewerRuntimeHostHandoffEvidence,
} from "@/lib/runtime/contracts";
import { CandidateBuildRefusal, RuntimeIdempotencyConflictError } from "@/lib/runtime/contracts";

import { stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { redactMonitorText } from "@/lib/monitor/redact";
import { RuntimeJournal } from "./journal";

/** The generation identity the running runtime-host process booted from.
    A `null` revision means the process predates staged generations (the
    legacy fixed-tag image) and can never be proven current. */
export interface RuntimeHostGeneration {
  image: string | null;
  revision: string | null;
}

export interface RuntimeHostHandoffContext {
  deploymentId: string;
  revision: string;
  successor: ViewerReleaseIdentity;
  previous: RuntimeHostGeneration;
}

export type PromotedHealth = ViewerHealthEvidence & {
  handoffCommit?: {
    guard: NonNullable<Parameters<RuntimeJournal["updateViewerDeployment"]>[2]>;
    deadline: number;
    release(): void;
  };
};

export interface ViewerDeploymentAdapter {
  servingProgress?(): string | null;
  /** Durably stages the candidate image as the successor runtime-host
      generation: a dockerd-owned successor container waiting on the singleton
      fence, the service image tag repointed, the release record written, and
      the predecessor's restart policy disabled so the stale image cannot
      restart. Resolves only once the successor observably exists; never
      stops the predecessor and never signals Viewer containers or engine
      hosts — the predecessor's own graceful exit afterwards is the handoff. */
  stageRuntimeHostSuccessor(candidate: ViewerReleaseIdentity): Promise<void>;
  /** Runs outside the runtime-host process and returns the successor's
      durable startup phases plus a matching framed-protocol response. */
  verifyRuntimeHostSuccessor(candidate: ViewerReleaseIdentity): Promise<ViewerRuntimeHostHandoffEvidence>;
  reconcile(): Promise<void>;
  resolveRevision(revision: string, trackedBranch?: boolean): Promise<string>;
  buildCandidate(deploymentId: string, revision: string): Promise<ViewerReleaseIdentity>;
  startCandidate(candidate: ViewerReleaseIdentity): Promise<void>;
  currentRelease(): Promise<ViewerReleaseIdentity | null>;
  currentMcpRuntime(): Promise<ViewerMcpRuntimeIdentity>;
  reconcileMcpRuntime(revision: string): Promise<ViewerMcpRuntimeReconciliation | null>;
  verifyCandidate(candidate: ViewerReleaseIdentity): Promise<ViewerHealthEvidence>;
  /** Makes sure both large state databases have a local copy from the last
      hour, while the serving release still answers. Throws a
      {@link CandidateBuildRefusal} when one cannot be made; the deployment then
      ends before the switch. `resumed` names the candidate of a promotion this
      host inherited: once that promotion fenced the serving release or
      published its target, no copy is taken. */
  copyState(resumed?: ViewerReleaseIdentity): Promise<void>;
  promote(candidate: ViewerReleaseIdentity): Promise<ViewerMcpRuntimePublicationEvidence>;
  verifyPromoted(candidate: ViewerReleaseIdentity, signal?: AbortSignal): Promise<PromotedHealth>;
  candidateLog(candidate: ViewerReleaseIdentity): Promise<string[]>;
  rollback(
    previous: ViewerReleaseIdentity,
    candidate: ViewerReleaseIdentity,
    previousMcpRuntime: ViewerMcpRuntimeIdentity,
  ): Promise<ViewerMcpRuntimePublicationEvidence>;
  retire(release: ViewerReleaseIdentity): Promise<void>;
  retainOnly(releases: ViewerReleaseIdentity[]): Promise<void>;
}

export interface ViewerDeploymentCoordinatorOptions {
  defaultRevision?: string;
  ownerAlive?: (owner: ViewerDeploymentOwner) => boolean;
  /** The generation this runtime-host process booted from. Production #518:
      the host ran a baked stale image for hours after the fixed sources were
      deployed, because nothing in the exact-SHA contract ever replaced the
      long-lived singleton. Bun loads modules once at boot, so only a
      successor process can execute the deployed revision. */
  hostGeneration?: () => RuntimeHostGeneration;
  /** Observes a staged successor handoff. Invoked only after the terminal
      successor staging is durable, while the deployment remains active in
      `host-handoff`. The successor generation owns terminal success after it
      has acquired the fence and proved that it is serving. */
  onHostHandoff?: (context: RuntimeHostHandoffContext) => void;
  /** #1216: the deployment's own narration. Three deployments in a row left
      no trace of whether a runtime-host successor was even attempted, because
      the only step that stages one decided silently and parked its failures in
      the journal without printing them. */
  log?: (line: string) => void;
}

function validRequestedRevision(revision: string): boolean {
  return revision === "origin/main" || isExactRevision(revision) || isRevisionPrefix(revision) || isCanonicalBranchRef(revision);
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "viewer deployment failed";
  const redacted = redactMonitorText(message
    .replace(/[\r\n]+/g, " ")
    .replace(/\/(?:home\/[^/\s]+|Users\/[^/\s]+|root|tmp|var\/folders|private\/var|opt)\/[^\r\n"'<>|,;]*/g, "[redacted-path]")
    .replace(/\b(?:getaddrinfo\s+)?(?:ENOTFOUND|EAI_AGAIN)\s+[^\s,;]+/gi, match => `${match.slice(0, match.lastIndexOf(" "))} [redacted-host]`)
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!js\b)[a-z]{2,}\b/gi, "[redacted-host]"));
  return redacted.slice(0, 500);
}

class RefusalTransitionWriteError extends Error {
  constructor(readonly writeError: unknown) {
    super("candidate refusal journal transition could not be committed");
  }
}

async function writeRefusalTransition<T>(write: () => T): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { return write(); }
    catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise<void>(resolve => setTimeout(resolve, 20));
    }
  }
  throw new RefusalTransitionWriteError(lastError);
}

/** Journal rows written before a field existed replay through here, so every
    list is recovered rather than assumed present. */
function mcpRuntimeStatus(status: ViewerDeploymentStatus): ViewerDeploymentStatus["mcpRuntime"] {
  const recordedHealth = status.health.flatMap((evidence) => evidence.mcpRuntime ? [evidence.mcpRuntime] : []);
  const runtime = status.mcpRuntime;
  if (runtime) {
    return {
      ...runtime,
      publications: runtime.publications ?? [],
      health: runtime.health ?? recordedHealth,
    };
  }
  return {
    candidate: status.candidate?.mcpRuntime ?? null,
    previous: status.previous?.mcpRuntime ?? null,
    publications: [],
    health: recordedHealth,
  };
}

/** Health gates carry MCP evidence only once a candidate has a managed runtime. */
function mcpRuntimeStatusWithHealth(status: ViewerDeploymentStatus, evidence: ViewerHealthEvidence): ViewerDeploymentStatus["mcpRuntime"] {
  const runtime = mcpRuntimeStatus(status);
  return evidence.mcpRuntime ? { ...runtime, health: [...runtime.health, evidence.mcpRuntime] } : runtime;
}

const SERVING_CANCELLED = "serving verification cancelled by operator";

interface HandoffRecovery {
  deploymentId: string;
  revision: string;
  reason: string;
  restored?: ViewerMcpRuntimePublicationEvidence;
}

export class ViewerDeploymentCoordinator {
  private readonly servingWaits = new Map<string, AbortController>();
  private readonly tasks = new Map<string, Promise<void>>();
  private admissionQueue: Promise<void> = Promise.resolve();
  private readonly defaultRevision: string;
  private readonly ownerAlive: (owner: ViewerDeploymentOwner) => boolean;
  private readonly hostGeneration?: () => RuntimeHostGeneration;
  private readonly onHostHandoff?: (context: RuntimeHostHandoffContext) => void;
  private readonly log: (line: string) => void;

  constructor(
    private readonly journal: RuntimeJournal,
    private readonly adapter: ViewerDeploymentAdapter,
    private readonly owner: ViewerDeploymentOwner,
    options: ViewerDeploymentCoordinatorOptions = {},
  ) {
    this.defaultRevision = options.defaultRevision ?? "origin/main";
    this.ownerAlive = options.ownerAlive ?? ((candidate) =>
      procBackend.pidAlive(candidate.pid)
      && (candidate.startIdentity === null || procBackend.processIdentity(candidate.pid) === candidate.startIdentity));
    this.hostGeneration = options.hostGeneration;
    this.onHostHandoff = options.onHostHandoff;
    this.log = options.log ?? ((line) => console.error(line));
  }

  async requestViewerDeployment(request: ViewerDeploymentRequest): Promise<ViewerDeploymentReceipt> {
    if (request.reconcileOnly !== undefined && typeof request.reconcileOnly !== "boolean") throw new Error("invalid reconciliation flag");
    const requested = request.trackedRevision?.toLowerCase() ?? (request.ref?.trim() || request.revision?.trim() || this.defaultRevision);
    if (!request.idempotencyKey || request.idempotencyKey.length > 200 || /[\r\n]/.test(request.idempotencyKey)) throw new Error("deployment idempotencyKey is invalid");
    if (request.trackedRevision !== undefined && (request.ref !== undefined || request.revision !== undefined
      || !/^[0-9a-f]{7,40}$/.test(requested))) throw new Error(REQUESTED_REVISION_REFUSAL);
    if (request.approvedRevision !== undefined && (request.trackedRevision === undefined || !isExactRevision(request.approvedRevision))) {
      throw new Error("a grant requires a tracked target and a full approved SHA");
    }
    if (!validRequestedRevision(requested)) throw new Error(REQUESTED_REVISION_REFUSAL);
    if (request.reconcileOnly) return this.journal.reconcileViewerDeployment(request.idempotencyKey, requested);
    return this.runAdmissionExclusive(async () => {
      try { return await this.admit(request, requested); }
      catch (error) {
        if (!(error instanceof DeploymentRevisionRefused)) throw error;
        return this.journal.reconcileViewerDeployment(request.idempotencyKey, requested, error);
      }
    });
  }

  async findViewerDeploymentByIdempotencyKey(idempotencyKey: string): Promise<ViewerDeploymentStatus | null> {
    // A request survives its socket disconnect. Wait for admissions already
    // received by this host before treating a missing receipt as absent.
    return this.runAdmissionExclusive(async () => this.journal.viewerDeploymentByIdempotencyKey(idempotencyKey));
  }

  cancelViewerDeployment(deploymentId: string): ViewerDeploymentStatus | null {
    const status = this.journal.viewerDeployment(deploymentId);
    if (!status) return null;
    if (status.error === SERVING_CANCELLED) return status;
    const wait = this.servingWaits.get(deploymentId);
    if (status.phase !== "post-promotion-health" || status.terminal || !wait) {
      throw new Error("deployment is not waiting for serving readiness");
    }
    // Persist intent before interrupting the probe. Recovery honors the same
    // intent after reconciling the old adapter; rollback still owns cleanup.
    const cancelled = this.journal.updateViewerDeployment(deploymentId, { error: SERVING_CANCELLED });
    wait.abort(new Error(SERVING_CANCELLED));
    return cancelled;
  }

  private async admit(request: ViewerDeploymentRequest, requestedRevision: string): Promise<ViewerDeploymentReceipt> {
    /* Replay first: a retry after a lost response presents the same idempotency
       key, and the original receipt is the record that this key was admitted
       once. */
    const existing = this.journal.viewerDeploymentByIdempotencyKey(request.idempotencyKey);
    if (existing) {
      if (existing.requestedRevision !== requestedRevision) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
      if (request.approvedRevision !== undefined && request.approvedRevision !== existing.revision) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
      if (!existing.terminal
        && existing.owner.pid === this.owner.pid
        && existing.owner.startIdentity === this.owner.startIdentity) {
        this.start(existing);
      }
      return { state: "accepted", deploymentId: existing.deploymentId, revision: existing.revision, replayed: true };
    }
    this.journal.assertViewerDeploymentOpen(request.idempotencyKey, requestedRevision);
    const tracked = request.trackedRevision !== undefined || isRevisionPrefix(requestedRevision);
    const prefixTarget = tracked ? await this.adapter.resolveRevision(requestedRevision, true) : null;
    if (prefixTarget !== null && (!isExactRevision(prefixTarget) || !prefixTarget.startsWith(requestedRevision.toLowerCase()))) {
      throw new Error("canonical repository did not resolve the requested commit prefix");
    }
    if (prefixTarget !== null) assertApprovedRevision(request.approvedRevision, prefixTarget);
    const active = this.journal.activeViewerDeployment();
    if (active) {
      if (active.revision === (prefixTarget ?? requestedRevision)) {
        const joined = await this.journal.joinActiveViewerDeployment({
          idempotencyKey: request.idempotencyKey,
          requestedRevision,
          expectedDeploymentId: active.deploymentId,
        });
        if (joined) return joined;
      }
      return { state: "busy", deploymentId: active.deploymentId, revision: active.revision };
    }
    const revision = prefixTarget ?? await this.adapter.resolveRevision(requestedRevision);
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("canonical repository did not resolve an immutable commit SHA");

    const receipt = this.journal.admitViewerDeployment({ idempotencyKey: request.idempotencyKey, requestedRevision, revision }, this.owner);
    if (receipt.state === "accepted") {
      const status = this.journal.viewerDeployment(receipt.deploymentId);
      if (status && !status.terminal && status.owner.pid === this.owner.pid && status.owner.startIdentity === this.owner.startIdentity) {
        this.start(status);
      }
    }
    return receipt;
  }

  private runAdmissionExclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.admissionQueue.then(work);
    this.admissionQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  readViewerDeployment(deploymentId: string): ViewerDeploymentStatus | null {
    const status = this.journal.viewerDeployment(deploymentId);
    if (!status || status.terminal || status.phase !== "post-promotion-health") return status;
    const servingProgress = this.adapter.servingProgress?.();
    return servingProgress ? { ...status, servingProgress } : status;
  }

  recordMcpRuntimeReconciliation(reconciliation: ViewerMcpRuntimeReconciliation): ViewerDeploymentStatus | null {
    const { publication, health } = reconciliation;
    const status = this.journal.latestViewerDeploymentForRevision(publication.revision);
    if (!status?.candidate || status.phase !== "succeeded" || !status.terminal) return status;
    const runtime: ViewerMcpRuntimeIdentity = {
      source: publication.source,
      revision: publication.revision,
      releaseId: publication.releaseId,
      artifactDigest: publication.artifactDigest,
      stagedAt: publication.stagedAt,
    };
    const current = mcpRuntimeStatus(status);
    const publicationRecorded = current.publications.some((item) =>
      item.action === publication.action
      && item.revision === publication.revision
      && item.artifactDigest === publication.artifactDigest);
    const healthRecorded = current.health.some((item) =>
      item.ok
      && item.revision === health.revision
      && item.artifactDigest === health.artifactDigest);
    if (publicationRecorded && healthRecorded && status.candidate.mcpRuntime?.artifactDigest === runtime.artifactDigest) {
      return status;
    }
    return this.journal.updateViewerDeployment(status.deploymentId, {
      candidate: { ...status.candidate, mcpRuntime: runtime },
      mcpRuntime: {
        ...current,
        candidate: runtime,
        publications: publicationRecorded ? current.publications : [...current.publications, publication],
        health: healthRecorded ? current.health : [...current.health, health],
      },
    });
  }

  async recover(): Promise<ViewerDeploymentStatus | null> {
    await this.adapter.reconcile();
    const active = this.journal.activeViewerDeployment();
    if (!active) return null;
    if ((active.phase as string) === "waiting-for-artifact") {
      // Explicit-SHA artifact waits were retired. Keep their recorded reason
      // and close the journal row without ever entering the deployment runner.
      const legacy = active as unknown as { artifactWait?: { detail?: unknown; since?: unknown } };
      const reason = typeof legacy.artifactWait?.detail === "string" ? legacy.artifactWait.detail
        : active.error && !active.error.startsWith("unsupported deployment phase:") ? active.error
        : "This explicit update was waiting for artifact verification";
      return this.recoveryUpdate(active, {
        phase: "failed", terminal: true,
        error: reason,
      });
    }
    const sameOwner = active.owner.pid === this.owner.pid && active.owner.startIdentity === this.owner.startIdentity;
    if (!sameOwner && this.ownerAlive(active.owner)) return active;
    if (!sameOwner) {
      // A busy recovery must leave the host listener free to start. The old
      // owner was proved gone and the compare-and-swap rechecks its row.
      if (!this.tasks.has(active.deploymentId)) {
        const task = this.recoveryUpdate(active, { owner: this.owner }).then(async row => { if (this.owns(row)) await this.run(row); })
          .catch(error => this.log(`[viewer deployment] ${safeError(error)}`))
          .finally(() => this.tasks.delete(active.deploymentId));
        this.tasks.set(active.deploymentId, task);
      }
      return this.journal.viewerDeployment(active.deploymentId);
    }
    this.start(active);
    return active;
  }

  async waitForDeployment(deploymentId: string): Promise<ViewerDeploymentStatus | null> {
    await this.tasks.get(deploymentId);
    return this.journal.viewerDeployment(deploymentId);
  }

  /** Production #518: the runtime-host Bun process loads its modules once at
      boot, and its container runs a baked image — a succeeded exact-SHA
      deployment previously left the singleton executing a stale generation
      (the pre-#389 broker kept failing promptless Claude resume adoption
      with "message content is required" for hours after the fix shipped).
      After the blue-green promotion is healthy, a generation
      mismatch stages the freshly built candidate image as the successor
      runtime-host release. The deployment remains active in its durable
      host-handoff phase through predecessor exit. The successor writes
      terminal success after acquiring the fence and proving readiness. */
  private async stageDriftedHostSuccessor(status: ViewerDeploymentStatus): Promise<RuntimeHostHandoffContext | null> {
    const trace = (line: string) => this.log(`[viewer deployment] ${status.deploymentId} host-handoff ${line}`);
    if (!this.hostGeneration || !status.candidate) {
      trace("skipped: this runtime host does not track its own generation, so no successor can be staged");
      return null;
    }
    const running = this.hostGeneration();
    if (running.revision === status.revision && running.image === status.candidate.image) {
      trace(`not required: the runtime host already runs ${status.revision}`);
      return null;
    }
    trace(`staging a successor for ${status.revision}; the running generation is ${running.revision ?? "untracked"}`);
    await this.adapter.stageRuntimeHostSuccessor(status.candidate);
    trace(`staged; the successor waits for the singleton fence while this generation hands off ${status.revision}`);
    return {
      deploymentId: status.deploymentId,
      revision: status.revision,
      successor: status.candidate,
      previous: running,
    };
  }

  private start(status: ViewerDeploymentStatus): void {
    if (this.tasks.has(status.deploymentId) || status.terminal) return;
    const task = this.run(status)
      .catch((error) => this.log(`[viewer deployment] ${safeError(error)}`))
      .finally(() => this.tasks.delete(status.deploymentId));
    this.tasks.set(status.deploymentId, task);
  }

  // One operation can own promotion. Its fallback must survive a locked
  // runtime journal and a controller restart. Only the matching active row
  // reads this slot. The next operation replaces it.
  private memoryRecovery?: HandoffRecovery;

  private handoffRecovery(status: ViewerDeploymentStatus): HandoffRecovery | undefined {
    let record = this.memoryRecovery;
    if (this.journal.filename !== ":memory:") {
      try { record = JSON.parse(fs.readFileSync(this.journal.filename + ".handoff-recovery", "utf8")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return;
      }
    }
    if (record?.deploymentId === status.deploymentId && record.revision === status.revision) return record;
  }

  private saveRecovery(status: ViewerDeploymentStatus, reason: string, restored?: ViewerMcpRuntimePublicationEvidence) {
    const record = { deploymentId: status.deploymentId, revision: status.revision, reason, restored };
    if (this.journal.filename === ":memory:") this.memoryRecovery = record;
    else writeJsonDurably(this.journal.filename + ".handoff-recovery", record);
  }

  /** A pending rollback has no commit budget left. Keep one retry at a time,
   * with a capped delay and no held transaction. Re-read after an uncertain
   * reply before retrying the same journal transition. */
  private async recoveryUpdate(status: ViewerDeploymentStatus, change: Parameters<RuntimeJournal["updateViewerDeployment"]>[1]) {
    let delay = 25;
    for (;;) {
      try {
        return this.journal.updateViewerDeployment(status.deploymentId, change, commit => commit(), status.revisionNumber);
      } catch (error) {
        const latest = this.journal.viewerDeployment(status.deploymentId);
        if (latest && latest.revisionNumber !== status.revisionNumber) return latest;
        if (!stateLockDeferral(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 1000);
      }
    }
  }

  private owns(status: ViewerDeploymentStatus) {
    return status.owner.pid === this.owner.pid && status.owner.startIdentity === this.owner.startIdentity;
  }

  private async restore(status: ViewerDeploymentStatus, cause: string) {
    if (!status.previous || !status.candidate) throw new Error("rollback release identity is missing");
    const recorded = await this.recordCandidateLog(status);
    if (recorded.terminal || recorded.phase !== "rolling-back" || !this.owns(recorded)) return recorded;
    const runtime = mcpRuntimeStatus(recorded);
    if (!runtime.previous) throw new Error("rollback MCP runtime identity is missing");
    let publication = this.handoffRecovery(recorded)?.restored;
    if (publication) {
      const serving = await this.adapter.currentRelease();
      const mcp = await this.adapter.currentMcpRuntime();
      if (publication.action !== "restore" || publication.durable !== true
        || publication.revision !== runtime.previous.revision || publication.artifactDigest !== runtime.previous.artifactDigest
        || publication.source !== runtime.previous.source || publication.releaseId !== runtime.previous.releaseId
        || serving?.revision !== status.previous.revision || serving.container !== status.previous.container
        || serving.image !== status.previous.image || serving.endpoint !== status.previous.endpoint
        || mcp.revision !== runtime.previous.revision || mcp.source !== runtime.previous.source
        || mcp.artifactDigest !== runtime.previous.artifactDigest || mcp.releaseId !== runtime.previous.releaseId) {
        throw new Error("serving identity changed after rollback");
      }
    } else {
      publication = await this.adapter.rollback(status.previous, status.candidate, runtime.previous);
      this.saveRecovery(recorded, cause, publication);
    }
    await this.adapter.retire(status.candidate);
    return this.recoveryUpdate(recorded, {
      phase: "rolled-back", terminal: true, error: cause,
      mcpRuntime: { ...runtime, publications: [...runtime.publications, publication] },
    });
  }

  private retryFencedRollback(status: ViewerDeploymentStatus): void {
    const retry = setTimeout(() => {
      const current = this.journal.activeViewerDeployment();
      if (!current || current.deploymentId !== status.deploymentId || current.phase !== "rolling-back"
        || current.terminal || !this.owns(current)) return;
      this.start(current);
    }, 1_000);
    retry.unref();
  }

  private async recordCandidateLog(status: ViewerDeploymentStatus): Promise<ViewerDeploymentStatus> {
    if (!status.candidate || status.candidateLog !== undefined || status.candidateLogError !== undefined) return status;
    let update: Pick<ViewerDeploymentStatus, "candidateLog"> | Pick<ViewerDeploymentStatus, "candidateLogError">;
    try { update = { candidateLog: await this.adapter.candidateLog(status.candidate) }; }
    catch (error) { update = { candidateLogError: safeError(error) }; }
    try { return this.journal.updateViewerDeployment(status.deploymentId, update, commit => commit(), status.revisionNumber); }
    catch { return this.journal.viewerDeployment(status.deploymentId) ?? status; } // A diagnostic write must never prevent rollback.
  }

  /** Ends a deployment whose switch never began: the serving release stays as
      it is and only the candidate is removed. The reason and its evidence are
      durable before that, because image cleanup can fail and must never replace
      why the candidate was refused. */
  private async endUnswitched(
    status: ViewerDeploymentStatus,
    reason: string,
    evidence: Partial<Pick<ViewerDeploymentStatus, "health" | "retryReason" | "retryAfter">> = {},
  ): Promise<ViewerDeploymentStatus> {
    const refused = await writeRefusalTransition(() =>
      this.journal.updateViewerDeployment(status.deploymentId, { ...evidence, error: reason }));
    let error = reason;
    try { await this.adapter.retire(refused.candidate!); }
    catch (cleanupError) { error += `; candidate cleanup failed: ${safeError(cleanupError)}`; }
    return writeRefusalTransition(() =>
      this.journal.updateViewerDeployment(status.deploymentId, { phase: "failed", terminal: true, error }));
  }

  private async run(initial: ViewerDeploymentStatus): Promise<void> {
    let status = initial;
    let stateCopied = false;
    try {
      while (!status.terminal && this.owns(status)) {
        if (status.phase === "admitted") {
          status = this.journal.updateViewerDeployment(status.deploymentId, { phase: "building" });
          continue;
        }
        if (status.phase === "building") {
          const candidate = await this.adapter.buildCandidate(status.deploymentId, status.revision);
          if (!candidate.mcpRuntime
            || candidate.mcpRuntime.source !== "managed"
            || candidate.mcpRuntime.revision !== status.revision) {
            throw new Error("candidate MCP runtime does not match the deployment revision");
          }
          status = this.journal.updateViewerDeployment(status.deploymentId, {
            phase: "candidate-starting",
            candidate,
            mcpRuntime: { ...mcpRuntimeStatus(status), candidate: candidate.mcpRuntime },
          });
          continue;
        }
        if (status.phase === "candidate-starting") {
          if (!status.candidate) throw new Error("candidate identity is missing");
          await this.adapter.startCandidate(status.candidate);
          status = this.journal.updateViewerDeployment(status.deploymentId, { phase: "candidate-health" });
          continue;
        }
        if (status.phase === "candidate-health") {
          if (!status.candidate) throw new Error("candidate identity is missing");
          // A crash after persisting a refusal and before retirement must
          // resume cleanup from that durable decision, never verify again.
          const priorRefusal = status.error && status.health.at(-1)?.ok === false
            ? status.health.at(-1) : undefined;
          const evidence = priorRefusal ?? await this.adapter.verifyCandidate(status.candidate);
          const health = priorRefusal ? status.health : [...status.health, evidence];
          if (!evidence.ok) {
            const refusal = priorRefusal
              ? status.error!
              : evidence.detail ?? "candidate health gate failed";
            status = await this.endUnswitched(status, refusal, { health,
              ...(evidence.retry ? { retryReason: evidence.retry.reason, retryAfter: evidence.retry.after } : {}),
            });
            continue;
          }
          /* Before the `promoting` record: a failure here retires the
             candidate and never enters the rollback, which fences the
             release that is still serving. */
          await this.adapter.copyState();
          stateCopied = true;
          const previous = await this.adapter.currentRelease();
          if (!previous) throw new Error("previous healthy release identity is unavailable");
          const previousMcpRuntime = await this.adapter.currentMcpRuntime();
          status = this.journal.updateViewerDeployment(status.deploymentId, {
            health,
            previous,
            phase: "promoting",
            mcpRuntime: { ...mcpRuntimeStatusWithHealth(status, evidence), previous: previousMcpRuntime },
          });
          continue;
        }
        if (status.phase === "promoting") {
          if (!status.candidate) throw new Error("candidate identity is missing");
          /* The only error a row can carry here is a refused copy whose
             cleanup was interrupted. */
          if (status.error) { status = await this.endUnswitched(status, status.error); continue; }
          /* Move the controller to the candidate's runtime-host image before
             it changes the Viewer target. The predecessor image may contain
             an adapter that cannot fence provisioning from the release it
             serves. The successor recovers this same promoting row and runs
             the promotion through its own adapter. */
          const handoff = await this.stageDriftedHostSuccessor(status);
          if (handoff) {
            this.onHostHandoff?.(handoff);
            return;
          }
          /* Another host wrote this row, a crash or a handover ago, so its
             copies may be old. A refusal ends here: the rollback is for a
             release this promotion already fenced. */
          if (!stateCopied) {
            try { await this.adapter.copyState(status.candidate); }
            catch (error) {
              if (!(error instanceof CandidateBuildRefusal)) throw error;
              status = await this.endUnswitched(status, safeError(error), error.retry
                ? { retryReason: error.retry.reason, retryAfter: error.retry.after } : {});
              continue;
            }
            stateCopied = true;
          }
          const publication = await this.adapter.promote(status.candidate);
          /* #1216: the promote's hot-state hand-over used to leave no trace in
             the runtime-host log at all — the ordered steps and their waits
             lived only in the adapter phase file, which is deleted the moment
             the action returns. */
          if (publication.hotStateHandOver) {
            this.log(`[viewer deployment] ${status.deploymentId} promote hot-state hand-over: ${publication.hotStateHandOver}`);
          }
          const runtime = mcpRuntimeStatus(status);
          status = this.journal.updateViewerDeployment(status.deploymentId, {
            phase: "post-promotion-health",
            mcpRuntime: { ...runtime, publications: [...runtime.publications, publication] },
          });
          continue;
        }
        if (status.phase === "post-promotion-health") {
          if (!status.candidate) throw new Error("candidate identity is missing");
          const interrupted = this.handoffRecovery(status);
          if (interrupted) throw new Error(interrupted.reason);
          if (status.error === SERVING_CANCELLED) throw new Error(SERVING_CANCELLED);
          const wait = new AbortController();
          this.servingWaits.set(status.deploymentId, wait);
          let handoffCommit: PromotedHealth["handoffCommit"];
          try {
            const { handoffCommit: acceptance, ...evidence } = await this.adapter.verifyPromoted(status.candidate, wait.signal);
            handoffCommit = acceptance;
            wait.signal.throwIfAborted();
            const health = [...status.health, evidence];
            if (!evidence.ok) {
              status = this.journal.updateViewerDeployment(status.deploymentId, {
                health, phase: "rolling-back", error: evidence.detail ?? "post-promotion health gate failed",
              });
              continue;
            }
            if (!status.previous) throw new Error("previous release identity is missing");
            await this.adapter.retainOnly([status.candidate, status.previous]);
            wait.signal.throwIfAborted();
            const update = { error: null, health, phase: "host-handoff" as const, terminal: false,
              mcpRuntime: mcpRuntimeStatusWithHealth(status, evidence) };
            if (acceptance) {
              this.saveRecovery(status, "historical handoff commit interrupted");
              const checkDeadline = () => {
                if (performance.now() >= acceptance.deadline) throw new Error("historical handoff commit deadline expired");
              };
              // Retry only admission. The journal and every partial reservation
              // have unwound before the asynchronous backoff. Recheck custody
              // on every attempt under the original promoted-health deadline.
              status = await waitForStateLock("runtime.handoff.commit", () => {
                checkDeadline();
                return this.journal.updateViewerDeployment(status.deploymentId, update, (commit, db) =>
                  acceptance.guard(() => { checkDeadline(); commit(); }, db), status.revisionNumber);
              }, { signal: wait.signal, waitMs: acceptance.deadline - performance.now() });
            } else status = this.journal.updateViewerDeployment(status.deploymentId, update);
          } finally {
            this.servingWaits.delete(status.deploymentId);
            handoffCommit?.release();
          }
          continue;
        }
        if (status.phase === "host-handoff") {
          if (!status.candidate) throw new Error("candidate identity is missing");
          const handoff = await this.stageDriftedHostSuccessor(status);
          if (handoff) {
            /* #1268: this process is the predecessor. Its callback drains the
               listener, releases the singleton fence and exits, so any
               terminal write here necessarily precedes the hand-over it
               claims. Leave the durable phase active for the successor's
               coordinator recovery; only a generation that matches the
               candidate can reach the success write below. */
            this.onHostHandoff?.(handoff);
            return;
          }
          /* The adapter's framed probe is the completion authority. A local
             generation hint decides whether this process must stage and
             release a successor. Completion still requires durable startup
             evidence from the generation that actually owns the listener. */
          const runtimeHostHandoff = await this.adapter.verifyRuntimeHostSuccessor(status.candidate);
          status = this.journal.updateViewerDeployment(status.deploymentId, {
            error: null,
            phase: "succeeded",
            terminal: true,
            runtimeHostHandoff,
          });
          continue;
        }
        if (status.phase === "rolling-back") {
          status = await this.restore(status, status.error ?? "post-promotion health gate failed");
          continue;
        }
        throw new Error(`unsupported deployment phase: ${status.phase}`);
      }
    } catch (error) {
      if (error instanceof RefusalTransitionWriteError) {
        /* Keep the refusal path active for recovery. In particular, never let
           generic failure cleanup retire a candidate before its diagnosis is
           durable, or replace a saved refusal after terminal-write contention. */
        this.log(`[viewer deployment] ${status.deploymentId} refusal transition deferred: ${safeError(error.writeError)}`);
        return;
      }
      const message = safeError(error);
      const latest = this.journal.viewerDeployment(status.deploymentId) ?? status;
      if (latest.terminal || !this.owns(latest)) return;
      if (latest.phase === "host-handoff" && status.phase === "post-promotion-health") {
        // The guarded journal commit landed before its reply was lost.
        await this.run(latest);
        return;
      }
      if (latest.phase === "host-handoff") {
        /* The Viewer has already published, so this failure records the split
           loudly and releases deployment admission. Retaining an active row
           here cannot repair the handoff and blocks every later deployment. */
        this.log(`[viewer deployment] ${latest.deploymentId} host-handoff failed: ${message}`);
        this.journal.updateViewerDeployment(latest.deploymentId, {
          error: message,
          phase: "failed",
          terminal: true,
        });
        return;
      }
      if (latest.phase === "rolling-back" && !latest.terminal && this.owns(latest)
        && message.includes("native provisioning writer holds")) {
        this.log(`[viewer deployment] ${latest.deploymentId} rollback deferred: ${message}`);
        this.retryFencedRollback(latest);
        return;
      }
      const promotionStarted = latest.phase === "promoting" || latest.phase === "post-promotion-health" || latest.phase === "rolling-back";
      if (promotionStarted && latest.previous && latest.candidate) {
        /* #1077: a failure inside rolling-back is the rollback's own, and the
           record already names why the candidate was reverted. Replacing that
           reason with the rollback error ("rollback mirror did not converge")
           blamed the revert on the rollback machinery and hid the failed
           post-promotion probe that caused it. */
        const cause = latest.phase === "rolling-back" && latest.error && latest.error !== message
          ? `${latest.error}; first rollback attempt failed: ${message}`
          : message;
        try {
          if (latest.phase !== "rolling-back") this.saveRecovery(latest, message);
          const rolling = latest.phase === "rolling-back" ? latest
            : await this.recoveryUpdate(latest, { phase: "rolling-back", error: message });
          if (rolling.phase === "rolling-back" && this.owns(rolling)) {
            const end = await this.restore(rolling, cause);
            if (!end.terminal && this.owns(end)) await this.run(end);
          } else if (!rolling.terminal && this.owns(rolling)) await this.run(rolling);
          return;
        } catch (rollbackError) {
          const current = this.journal.viewerDeployment(latest.deploymentId);
          if (current?.phase === "rolling-back" && !current.terminal && this.owns(current)
            && safeError(rollbackError).includes("native provisioning writer holds")) {
            /* Keep the durable rollback active while an inherited native
               writer owns its fence. Startup recovery and this bounded retry
               both re-enter the adapter, which publishes only after exit. */
            this.log(`[viewer deployment] ${current.deploymentId} rollback deferred: ${safeError(rollbackError)}`);
            this.retryFencedRollback(current);
            return;
          }
          if (current && !current.terminal && this.owns(current)) await this.recoveryUpdate(current, {
            phase: "failed", terminal: true, error: `${cause}; rollback failed: ${safeError(rollbackError)}`,
          });
          return;
        }
      }
      if (latest.candidate) {
        try { await this.adapter.retire(latest.candidate); }
        catch (cleanupError) {
          this.journal.updateViewerDeployment(latest.deploymentId, {
            phase: "failed",
            terminal: true,
            error: `${message}; candidate cleanup failed: ${safeError(cleanupError)}`,
          });
          return;
        }
      }
      const retry = error instanceof CandidateBuildRefusal ? error.retry : undefined;
      this.journal.updateViewerDeployment(latest.deploymentId, {
        phase: "failed", terminal: true, error: message,
        ...(retry ? { retryReason: retry.reason, retryAfter: retry.after } : {}),
      });
    }
  }
}
