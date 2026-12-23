import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { DeploymentWorkVerdict } from "@/lib/runtime/contracts";
import type { InterruptionObligation } from "@/lib/runtime/interruptionObligations";
import { structuredStartupStatus } from "@/lib/runtime/startupStatus";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { fileToken } from "@/lib/state/cachedJsonFile";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { compactFile, handoffDirectory, mergeHandoff, pendingFile, pendingIds, readCompact,
  readPending, saveObservation, workAtDeadline } from "./protectedWorkStore";
import { PROTECTED_WORK_BUDGET_MS, SAMPLE_MS, inventoryName, prepareWorkInventory, readInventory, summarizeInventory,
  type CutIdentity, type WorkCutMode, type WorkInventory, type WorkRow } from "./protectedWorkInventory";

const processState = process as typeof process & { __llvCheckoutWorkGeneration?: string };
const generation = processState.__llvCheckoutWorkGeneration ??= randomUUID();
export interface WorkEvidence {
  capture(): { identities: CutIdentity[]; inventoryError?: string };
  prepare?(file: string, id: string, generation: string, now: number): Promise<DeploymentWorkVerdict>;
  read(row: Readonly<WorkRow>, cutAt: number, nextCutAt: number, successor: boolean): WorkObservation;
  /** False while structured startup can still find evidence moved under a row
      it decided. The seal lets rows settle; the verdict waits for this. */
  cutsFinal?(): boolean;
}

export type WorkObservation = Partial<Pick<WorkRow, "obligationId" | "watching" | "stage" | "owner" | "state" | "reason">> & { working?: true };

/** The dispatching process records demotion. Its first successor records
    startup recognition when the native launcher stopped the old Viewer directly. */
export function deploymentHandoff(dir: string, side: "predecessor" | "successor" = "predecessor") {
  let id: string;
  let cutAt: number;
  let deadline: number;
  let binding: string | null;
  try {
    const intent = JSON.parse(readFileSync(join(dir, "apply.json"), "utf8"));
    if (!intent.deploymentId || intent.admissionRefused || !(intent.state === "switching"
      || side === "successor" && (intent.state === "done" || intent.rolledBack))) return;
    id = intent.deploymentId;
    binding = fileToken(pendingFile(dir, id));
    const marker = JSON.parse(readFileSync(pendingFile(dir, id), "utf8"));
    if (!marker.generation || (marker.generation === generation) !== (side === "predecessor") || marker.nextCutAt) return;
    cutAt = Date.parse(marker.verdict.cutAt);
    deadline = Date.parse(marker.verdict.deadlineAt);
    if (side === "successor") {
      const file = join(handoffDirectory(dir, id), "successor");
      const owner = withFileTransactionAttempt(file, "deployment successor is busy", () => {
        if (!existsSync(file)) writeJsonDurably(file, generation);
        return JSON.parse(readFileSync(file, "utf8"));
      });
      if (owner !== generation) return;
    }
  } catch { return; }
  const path = handoffDirectory(dir, id);
  let complete = true;
  let closed = false;
  let heldBy: { phase: string; phaseMs: number | null } | undefined;
  const reportMissed = () => {
    const startup = side === "successor" ? structuredStartupStatus() : null;
    // The phase running at the deadline is the one that held the seal. A close
    // arriving later names that phase, whatever startup has reached since.
    heldBy ??= { phase: startup?.phase ?? "releasing structured hosts",
      phaseMs: startup?.phaseStartedAt ? Math.max(0, Date.now() - Date.parse(startup.phaseStartedAt)) : null };
    console.error("[protected work] handoff seal missed its deadline", { deploymentId: id, side,
      deadlineAt: new Date(deadline).toISOString(), lateMs: Math.max(0, Date.now() - deadline), ...heldBy });
  };
  const alarm = setTimeout(reportMissed, Math.max(0, deadline - Date.now()));
  alarm.unref?.();
  return {
    // A re-probe can still find the cut of a row the seal left undecided.
    onCut(cut: InterruptionObligation) {
      if (cut.reason === "account-guard" || Date.now() >= deadline
        || side === "successor" && Date.parse(cut.recordedAt) < cutAt || binding !== fileToken(pendingFile(dir, id))) return;
      const row: WorkRow = { conversationId: cut.conversationId, hostKey: cut.hostKey, process: cut.owner,
        claimEpoch: cut.claimEpoch, turnRef: cut.turnRef, stage: cut.stage ?? null,
        owner: cut.stage ? "pipeline controller" : "structured startup", obligationId: cut.id, watching: false,
        state: "owed", reason: "Continuation still owed" };
      try {
        const file = join(path, encodeURIComponent(cut.id) + ".json");
        if (!existsSync(file)) writeJsonDurably(file, row, { space: 0 });
      } catch (error) { complete = false; console.error("[protected work] handoff could not be saved", error); }
    },
    onUnresolved(row: CutIdentity) {
      if (Date.now() >= deadline || binding !== fileToken(pendingFile(dir, id))) return;
      const key = createHash("sha256").update(JSON.stringify([row.conversationId, row.hostKey, row.claimEpoch])).digest("hex");
      const file = join(path, key + ".undecided");
      try { if (!existsSync(file)) writeJsonDurably(file, row, { space: 0 }); }
      catch (error) { complete = false; console.error("[protected work] undecided row could not be saved", error); }
    },
    onCompletedTurn(hostKey: string, epoch: number, turnRef: string) {
      if (closed || Date.now() >= deadline) return;
      const key = createHash("sha256").update(JSON.stringify([hostKey, epoch, turnRef])).digest("hex");
      try { writeJsonDurably(join(path, key + ".completed"), { hostKey, epoch, turnRef }); }
      catch (error) { complete = false; console.error("[protected work] terminal turn could not be saved", error); }
    },
    close(released: boolean) {
      if (closed) return;
      clearTimeout(alarm);
      if (Date.now() >= deadline) { reportMissed(); return; }
      closed = true;
      if (binding !== fileToken(pendingFile(dir, id))) return;
      try { writeJsonDurably(join(path, "closed.json"), { complete: complete && released }); }
      catch (error) { console.error("[protected work] handoff closure could not be saved", error); }
    },
  };
}

export class CheckoutWorkObserver {
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private running = false;
  private prepared?: { id: string; file: string; verdict?: DeploymentWorkVerdict };

  constructor(private readonly dir: string, private readonly evidence: WorkEvidence, private readonly now: () => number) {}

  /** Preparation owns a private file. A late worker can never overwrite the
      admitted inventory. Only its bounded summary enters the Viewer. */
  prepare(id: string): void | Promise<void> {
    this.discardPrepared();
    const file = join(this.dir, "protected-work", `.prepare-${randomUUID()}.json`);
    const prepared: { id: string; file: string; verdict?: DeploymentWorkVerdict } = { id, file };
    this.prepared = prepared;
    const now = this.now();
    try {
      if (this.evidence.prepare) return this.evidence.prepare(file, id, generation, now)
        .then(verdict => {
          if (this.prepared === prepared) prepared.verdict = verdict;
          else rmSync(file, { force: true });
        })
        .catch(error => console.error("[protected work] deployment census unavailable", error));
      prepared.verdict = prepareWorkInventory(file, id, generation, now, this.evidence.capture());
    } catch (error) { console.error("[protected work] deployment census unavailable", error); }
  }

  private discardPrepared() {
    if (this.prepared) {
      try { rmSync(this.prepared.file, { force: true }); }
      catch (error) { console.error("[protected work] prepared census cleanup failed", error); }
    }
    this.prepared = undefined;
  }

  capture(id: string, mode: WorkCutMode = "switch"): DeploymentWorkVerdict {
    const now = this.now();
    const file = join(this.dir, inventoryName(id));
    const empty: WorkInventory = { deploymentId: id, generation, rows: [], cutAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + PROTECTED_WORK_BUDGET_MS).toISOString(), settledAt: new Date(now).toISOString() };
    try {
      if (mode === "no-restart") {
        this.discardPrepared();
        return saveObservation(this.dir, id, { ...empty, noRestart: true });
      }
      if (existsSync(pendingFile(this.dir, id))) return readPending(this.dir, id).verdict;
      const existing = readCompact(this.dir, id);
      if (existing) return existing;
      let verdict: DeploymentWorkVerdict;
      if (mode === "switch" && this.prepared?.id === id && this.prepared.verdict) {
        renameSync(this.prepared.file, file);
        verdict = this.prepared.verdict;
        this.prepared = undefined;
      } else if (existsSync(file)) {
        verdict = summarizeInventory(readInventory(this.dir, id));
      } else {
        const report = { ...empty, settledAt: mode === "unknown" ? empty.settledAt : null, discoveryOpen: mode === "switch",
          inventoryError: "The predecessor did not record a complete cut inventory" };
        writeJsonDurably(file, report, { space: 0 });
        verdict = summarizeInventory(report);
      }
      if (!verdict.settledAt) {
        for (const prior of pendingIds(this.dir)) {
          const marker = readPending(this.dir, prior);
          if (!marker.nextCutAt) writeJsonDurably(pendingFile(this.dir, prior), { ...marker, nextCutAt: Date.parse(verdict.cutAt) });
        }
        writeJsonDurably(pendingFile(this.dir, id), { generation, verdict }, { space: 0 });
      }
      writeJsonDurably(compactFile(this.dir, id), verdict, { space: 0 });
      this.schedule(0);
      return verdict;
    } catch (error) {
      console.error("[protected work] cut inventory persistence failed", error);
      return summarizeInventory(mode === "no-restart" ? { ...empty, noRestart: true }
        : { ...empty, inventoryError: "The cut inventory could not be persisted" });
    }
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.schedule(0);
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number) {
    if (!this.active || this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sample().catch(error => console.error("[protected work] observation failed", error));
    }, delay);
    this.timer.unref?.();
  }

  async sample() {
    if (this.running || !this.active) return;
    this.running = true;
    let delay = Infinity;
    try {
      for (const id of pendingIds(this.dir)) {
        try {
          const remaining = await this.observe(id);
          if (remaining !== null) delay = Math.min(delay, Math.max(1, remaining > 1000 ? remaining - 1000 : remaining), SAMPLE_MS);
        } catch (error) {
          delay = Math.min(delay, SAMPLE_MS);
          console.error("[protected work] observation deferred", { deploymentId: id, error });
        }
      }
    } finally {
      this.running = false;
      if (Number.isFinite(delay) || pendingIds(this.dir).length) this.schedule(Math.min(delay, SAMPLE_MS));
    }
  }

  private async observe(id: string) {
    const marker = pendingFile(this.dir, id);
    const markerVersion = fileToken(marker);
    const { verdict: last, nextCutAt } = readPending(this.dir, id);
    const deadline = Date.parse(last.deadlineAt);
    const expire = () => workAtDeadline(this.dir, id, last).settledAt ? null : 1000;
    if (this.now() >= deadline) return expire();
    const file = join(this.dir, inventoryName(id));
    const version = fileToken(file);
    const report = readInventory(this.dir, id);
    if (report.cutAt !== last.cutAt || report.deadlineAt !== last.deadlineAt) return deadline - this.now();
    const before = JSON.stringify(report);
    mergeHandoff(this.dir, report);
    if (!report.settledAt) {
      const cutAt = Date.parse(report.cutAt);
      for (const [index, row] of report.rows.entries()) {
        if (index && index % 8 === 0) await yieldTurn();
        if (!this.active) return null;
        if (this.now() >= deadline) return expire();
        if (row.state !== "owed") continue;
        try {
          const { working, ...evidence } = this.evidence.read(row, cutAt, nextCutAt ?? Infinity, report.generation !== generation);
          Object.assign(row, evidence, { workingAt: working && this.now() });
        } catch { row.reason = "Recovery evidence is unavailable"; }
      }
      if (!report.discoveryOpen && report.rows.every(row => row.state !== "owed") && (this.evidence.cutsFinal?.() ?? true)) report.settledAt = new Date(this.now()).toISOString();
    }
    if (this.now() >= deadline) return expire();
    if (before !== JSON.stringify(report) || report.settledAt
      || JSON.stringify(summarizeInventory(report)) !== JSON.stringify(readCompact(this.dir, id))) {
      withFileTransactionAttempt(compactFile(this.dir, id), "deployment work receipt is busy", () => {
        if (fileToken(marker) !== markerVersion || fileToken(file) !== version || this.now() >= deadline) return;
        saveObservation(this.dir, id, report);
      });
    }
    return existsSync(marker) ? deadline - this.now() : null;
  }
}
