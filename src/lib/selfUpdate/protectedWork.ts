import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { DeploymentWorkVerdict } from "@/lib/runtime/contracts";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { fileToken } from "@/lib/state/cachedJsonFile";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { checkoutDeployments, readWorkVerdicts, workVerdictsFile } from "./deployments";

import { PROTECTED_WORK_BUDGET_MS, inventoryName, readInventory, summarizeInventory,
  type CutIdentity, type WorkCutMode, type WorkInventory, type WorkRow } from "./protectedWorkInventory";

const SAMPLE_MS = 10_000;
const processState = process as typeof process & { __llvCheckoutWorkGeneration?: string };
const generation = processState.__llvCheckoutWorkGeneration ??= randomUUID();
export interface WorkEvidence {
  capture(): { identities: CutIdentity[]; inventoryError?: string };
  /** Only local durable reads. A later switch closes discovery of new cuts
      for this generation. Receipts for an already bound cut keep their key. */
  read(row: Readonly<WorkRow>, cutAt: number, nextCutAt: number, successor: boolean): WorkObservation;
}

export type WorkObservation = Partial<Pick<WorkRow, "obligationId" | "watching" | "stage" | "owner" | "state" | "reason">>;

/** One owner in the serving Viewer. Each cut has its own durable inventory.
    The receipt can be repaired from it after a crash between the two writes. */
export class CheckoutWorkObserver {
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private running = false;
  private readonly pending = new Map<string, DeploymentWorkVerdict>();
  private readonly until = new Map<string, number>();
  private ledgerVersion?: string | null;

  constructor(private readonly dir: string, private readonly evidence: WorkEvidence, private readonly now: () => number) {}

  capture(id: string, mode: WorkCutMode = "switch"): DeploymentWorkVerdict {
    // A replay of dispatch must keep both the original census and its clock.
    try {
      return this.captureInventory(id, join(this.dir, inventoryName(id)), mode);
    } catch (error) {
      console.error("[protected work] cut inventory persistence failed", error);
      const now = this.now();
      const report = { deploymentId: id, generation, rows: [], cutAt: new Date(now).toISOString(),
        deadlineAt: new Date(now + PROTECTED_WORK_BUDGET_MS).toISOString(), settledAt: new Date(now).toISOString(),
        inventoryError: "The cut inventory could not be persisted" };
      return summarizeInventory(report);
    }
  }

  private captureInventory(id: string, file: string, mode: WorkCutMode): DeploymentWorkVerdict {
    let report: WorkInventory;
    if (existsSync(file)) report = readInventory(this.dir, id);
    else {
      const now = this.now();
      let capture: ReturnType<WorkEvidence["capture"]>;
      try { capture = mode === "switch" ? this.evidence.capture() : { identities: [],
        ...(mode === "unknown" ? { inventoryError: "The predecessor did not record a cut inventory" } : {}) }; }
      catch { capture = { identities: [], inventoryError: "The interrupted work inventory could not be read" }; }
      report = { deploymentId: id, generation, cutAt: new Date(now).toISOString(), deadlineAt: new Date(now + PROTECTED_WORK_BUDGET_MS).toISOString(),
        ...(mode === "no-restart" ? { noRestart: true } : {}),
        settledAt: capture.identities.length ? null : new Date(now).toISOString(), inventoryError: capture.inventoryError,
        rows: capture.identities.map(identity => ({ ...identity, state: "owed", obligationId: null,
          reason: identity.watching ? "Awaiting restart cut recognition" : "No recovery evidence for the captured turn" })) };
      writeJsonDurably(file, report, { space: 0 });
    }
    const verdict = summarizeInventory(report);
    if (!verdict.noRestart) {
      for (const prior of this.pending.keys()) if (prior !== id && !this.until.has(prior)) this.until.set(prior, Date.parse(report.cutAt));
    }
    if (!report.settledAt) this.pending.set(id, verdict);
    this.schedule();
    return verdict;
  }

  start() {
    if (this.active) return;
    this.active = true;
    try { this.refreshDeployments(); }
    catch (error) { console.error("[protected work] deployment census is unavailable", error); }
    this.schedule(0);
  }

  private refreshDeployments() {
    const version = fileToken(join(this.dir, "deployments.json"));
    if (version === this.ledgerVersion) return;
    // Admission order is stable across a restart. No-op receipts never cut a turn.
    let next = Infinity;
    for (const deployment of checkoutDeployments(this.dir, null).reverse()) {
      const verdict = deployment.protectedWork;
      if (!verdict || verdict.noRestart) continue;
      if (verdict.state === "observing") {
        this.pending.set(deployment.deploymentId, verdict);
        if (Number.isFinite(next)) this.until.set(deployment.deploymentId, next);
      }
      next = Date.parse(verdict.cutAt);
    }
    this.ledgerVersion = version;
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay = SAMPLE_MS) {
    if (!this.active || this.running || this.timer || !this.pending.size && this.ledgerVersion !== undefined) return;
    for (const { deadlineAt } of this.pending.values()) delay = Math.min(delay, Date.parse(deadlineAt) <= this.now() ? 1000 : Date.parse(deadlineAt) - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sample().catch(error => console.error("[protected work] observation failed", error));
    }, delay);
    this.timer.unref?.();
  }

  async sample() {
    if (this.running || !this.active) return;
    this.running = true;
    try {
      this.refreshDeployments();
      for (const [id, last] of this.pending) {
        try { await this.observe(id, last); }
        catch (error) { console.error("[protected work] observation deferred", { deploymentId: id, error }); }
      }
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  private async observe(id: string, last: DeploymentWorkVerdict) {
    const file = join(this.dir, inventoryName(id));
    const version = fileToken(file);
    const deadline = Date.parse(last.deadlineAt);
    let report: WorkInventory;
    try {
      report = readInventory(this.dir, id);
      if (report.cutAt !== last.cutAt || report.deadlineAt !== last.deadlineAt) throw new Error("Cut identity changed");
    } catch {
      if (this.now() >= deadline) this.publish(id, { ...last, state: "needs_decision",
        settledAt: last.deadlineAt, inventoryError: "The durable cut inventory is unreadable" }, file, version);
      return;
    }
    const before = JSON.stringify(report);
    if (!report.settledAt) {
      const cutAt = Date.parse(report.cutAt);
      for (const [index, row] of report.rows.entries()) {
        if (index && index % 8 === 0) await yieldTurn();
        if (!this.active) return;
        if (this.now() >= deadline) break;
        if (row.state !== "owed") continue;
        try {
          const evidence = this.evidence.read(row, cutAt, this.until.get(id) ?? Infinity, report.generation !== generation);
          if (this.now() < deadline) Object.assign(row, evidence);
        } catch { row.reason = "Recovery evidence is unavailable"; }
      }
      const now = this.now();
      if (now >= deadline) report.settledAt = report.deadlineAt;
      else if (report.rows.every(row => row.state !== "owed")) report.settledAt = new Date(now).toISOString();
    }
    const verdict = summarizeInventory(report);
    const changed = before !== JSON.stringify(report);
    if (changed || JSON.stringify(last) !== JSON.stringify(verdict)) this.publish(id, verdict, file, version, changed ? report : undefined);
  }

  private publish(id: string, verdict: DeploymentWorkVerdict, file: string, version: string | null, report?: WorkInventory) {
    const index = workVerdictsFile(this.dir);
    withFileTransactionAttempt(index, "protected-work verdict writer is busy", () => {
      // Another boot may have sampled or settled the same id during a yield.
      if (fileToken(file) !== version || this.ledgerVersion !== fileToken(join(this.dir, "deployments.json"))) return;
      const previous = readWorkVerdicts(this.dir);
      const current = previous[id];
      if (!current?.settledAt) {
        if (report) writeJsonDurably(file, report, { space: 0 });
        if (JSON.stringify(current) !== JSON.stringify(verdict)) writeJsonDurably(index, { ...previous, [id]: verdict }, { space: 0 });
      }
      if (current?.settledAt || verdict.settledAt) {
        this.pending.delete(id);
        this.until.delete(id);
      } else this.pending.set(id, verdict);
    });
  }
}
