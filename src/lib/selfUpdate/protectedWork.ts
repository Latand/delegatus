import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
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
  workPreview, type CutIdentity, type WorkCutMode, type WorkInventory, type WorkRow } from "./protectedWorkInventory";

const LATE_SAMPLE_MS = 60_000;
const latestSwitch = (dir: string) => join(dir, "protected-work", "latest-switch.json");

type Switch = { id: string; cutAt: string };
function readSwitch(dir: string): (Switch & { previous?: Switch }) | undefined {
  const file = latestSwitch(dir);
  if (!existsSync(file)) return;
  const valid = (value: Switch | undefined): value is Switch => typeof value?.id === "string" && !!value.id
    && typeof value.cutAt === "string" && Number.isFinite(Date.parse(value.cutAt));
  try {
    const marker: Switch & { previous?: Switch } = JSON.parse(readFileSync(file, "utf8"));
    if (valid(marker)) {
      const previous = marker.previous;
      return { id: marker.id, cutAt: marker.cutAt, ...(valid(previous) && { previous }) };
    }
  } catch { /* An unreadable pointer cannot authorize reopening its predecessor. */ }
  console.error("[protected work] invalid deployment switch pointer");
}

// A prepared switch fences its predecessor immediately. Only a proven
// refusal of that same switch can reopen the predecessor's window.
function undoRefusedSwitch(dir: string, id: string) {
  const file = latestSwitch(dir);
  if (!existsSync(file)) return;
  withFileTransactionAttempt(file, "deployment switch is busy", () => {
    const current = readSwitch(dir);
    if (current?.id !== id) return;
    const prior = current.previous;
    if (!prior) return rmSync(file, { force: true });
    const pending = pendingFile(dir, prior.id);
    if (existsSync(pending)) {
      const marker = readPending(dir, prior.id);
      if (marker.verdict.cutAt === prior.cutAt && marker.nextCutAt === Date.parse(current.cutAt)) {
        delete marker.nextCutAt;
        writeJsonDurably(pending, marker);
      }
    }
    writeJsonDurably(file, prior);
  });
}

function successorStart(dir: string, report: WorkInventory) {
  const file = join(handoffDirectory(dir, report.deploymentId), "successor");
  if (existsSync(file)) {
    const owner = JSON.parse(readFileSync(file, "utf8"));
    if (owner?.generation && owner.generation !== report.generation && Number.isFinite(owner.startedAt)) {
      return Math.max(Date.parse(report.cutAt), owner.startedAt);
    }
  }
  // Older successors recorded only the generation. Never credit work
  // done during preparation, before the next Viewer was running.
  return report.generation === generation ? null : Math.max(Date.parse(report.cutAt), performance.timeOrigin);
}
const processState = process as typeof process & { __llvCheckoutWorkGeneration?: string };
const generation = processState.__llvCheckoutWorkGeneration ??= randomUUID();
export interface WorkEvidence {
  capture(): { identities: CutIdentity[]; inventoryError?: string };
  prepare?(file: string, id: string, generation: string, now: number): Promise<DeploymentWorkVerdict>;
  read(row: Readonly<WorkRow>, cutAt: number, nextCutAt: number, successor: boolean): WorkObservation;
  progress?(row: Readonly<WorkRow>, from: number, until: number): Promise<WorkObservation | undefined>;
  /** False while structured startup can still find evidence moved under a row
      it decided. The seal lets rows settle; the verdict waits for this. */
  cutsFinal?(): boolean;
}

export type WorkObservation = Partial<Pick<WorkRow, "backfill" | "obligationId" | "watching" | "stage" | "owner" | "state" | "reason">> & { workingFrom?: string };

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
        if (!existsSync(file)) writeJsonDurably(file, { generation, startedAt: Date.now() });
        const saved = JSON.parse(readFileSync(file, "utf8"));
        return typeof saved === "string" ? saved : saved.generation;
      });
      if (owner !== generation) return;
      // The switch may have been prepared by a release without late tracking.
      if (!existsSync(latestSwitch(dir)) && binding === fileToken(pendingFile(dir, id))) {
        writeJsonDurably(latestSwitch(dir), { id, cutAt: marker.verdict.cutAt });
      }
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

  /** Preparation owns private files. A late worker can never overwrite the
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
          else this.removePreparation(file);
        })
        .catch(error => console.error("[protected work] deployment census unavailable", error));
      prepared.verdict = prepareWorkInventory(file, id, generation, now, this.evidence.capture());
    } catch (error) { console.error("[protected work] deployment census unavailable", error); }
  }

  private removePreparation(file: string) {
    for (const path of [file, file + ".receipt"]) {
      try { rmSync(path, { force: true }); }
      catch (error) { console.error("[protected work] prepared census cleanup failed", error); }
    }
  }

  private discardPrepared() {
    if (this.prepared) this.removePreparation(this.prepared.file);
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
        undoRefusedSwitch(this.dir, id);
        const verdict = saveObservation(this.dir, id, { ...empty, noRestart: true });
        this.schedule(0);
        return verdict;
      }
      if (existsSync(pendingFile(this.dir, id))) return readPending(this.dir, id).verdict;
      const existing = readCompact(this.dir, id);
      if (existing) return workPreview(existing);
      let verdict: DeploymentWorkVerdict;
      let preparedReceipt: string | undefined;
      if (mode === "switch" && this.prepared?.id === id && this.prepared.verdict) {
        renameSync(this.prepared.file, file);
        verdict = this.prepared.verdict;
        preparedReceipt = this.prepared.file + ".receipt";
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
        const file = latestSwitch(this.dir);
        withFileTransactionAttempt(file, "deployment switch is busy", () => {
          const prior = readSwitch(this.dir);
          const previous = prior && { id: prior.id, cutAt: prior.cutAt };
          writeJsonDurably(file, { id, cutAt: verdict.cutAt, previous });
        });
        for (const prior of pendingIds(this.dir)) {
          const marker = readPending(this.dir, prior);
          if (!marker.nextCutAt) writeJsonDurably(pendingFile(this.dir, prior), { ...marker, nextCutAt: Date.parse(verdict.cutAt) });
        }
        writeJsonDurably(pendingFile(this.dir, id), { generation, verdict }, { space: 0 });
      }
      const receipt = compactFile(this.dir, id);
      if (preparedReceipt && existsSync(preparedReceipt)) {
        mkdirSync(dirname(receipt), { recursive: true });
        renameSync(preparedReceipt, receipt);
      } else writeJsonDurably(receipt, verdict, { space: 0 });
      clearTimeout(this.timer);
      this.timer = undefined;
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
      try {
        if (await this.reconcileLatest()) delay = Math.min(delay, LATE_SAMPLE_MS);
      } catch (error) {
        console.error("[protected work] late recovery evidence unavailable", error);
        delay = Math.min(delay, LATE_SAMPLE_MS);
      }
    } finally {
      this.running = false;
      if (pendingIds(this.dir).length) delay = Math.min(delay, SAMPLE_MS);
      if (Number.isFinite(delay)) this.schedule(delay);
    }
  }

  private recovery(row: WorkRow, report: WorkInventory, next: number, from: number | null, budgetEnd: number): WorkObservation | Promise<WorkObservation> {
    let observation: WorkObservation;
    try {
      observation = this.evidence.read(row, Date.parse(report.cutAt), next, report.generation !== generation);
    } catch { observation = { reason: "Recovery evidence is unavailable" }; }
    // A failed automatic send does not rule out a manual continuation.
    if (observation.workingFrom || observation.state && observation.state !== "given_up" || row.watching && !observation.obligationId
      || from === null || !this.evidence.progress) return observation;
    const until = Math.min(next, this.now() + 1);
    const remaining = Math.min(SAMPLE_MS, budgetEnd - this.now());
    if (remaining <= 0 || from >= until) return observation;
    return this.readProgress(row, from, until, remaining, observation);
  }

  private async readProgress(row: WorkRow, from: number, until: number, remaining: number, observation: WorkObservation) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), remaining);
      });
      const progress = await Promise.race([this.evidence.progress!(row, from, until), timeout]);
      return progress ? { ...observation, ...progress } : observation;
    } catch { return observation; }
    finally { clearTimeout(timer); }
  }

  /** A settled cut leaves the pending queue. Only the most recent switch
      can still receive late evidence, and only its unresolved rows change. */
  private async reconcileLatest() {
    const marker = latestSwitch(this.dir);
    const binding = fileToken(marker);
    if (!binding) return false;
    const latest = readSwitch(this.dir);
    if (!latest || existsSync(pendingFile(this.dir, latest.id))) return false;
    const { id, cutAt } = latest;
    const current = readCompact(this.dir, id);
    if (!current?.settledAt || current.cutAt !== cutAt || !(current.owed || current.givenUp)) return false;
    if (this.now() <= Date.parse(current.settledAt)) return true;
    const file = join(this.dir, inventoryName(id));
    const version = fileToken(file);
    const report = readInventory(this.dir, id);
    if (report.cutAt !== cutAt || !report.settledAt) return false;
    const from = successorStart(this.dir, report);
    const budgetEnd = this.now() + SAMPLE_MS;
    // A crash between the detail and receipt writes leaves the count behind.
    const eligible = (row: WorkRow) => row.state === "owed" || row.state === "given_up";
    const before = JSON.stringify(report.rows);
    for (const [index, row] of report.rows.entries()) {
      if (!eligible(row)) continue;
      if (index && index % 8 === 0) await yieldTurn();
      if (!this.active || binding !== fileToken(marker)) return true;
      const evidence = await this.recovery(row, report, this.now() + 1, from, budgetEnd);
      if (!this.active || binding !== fileToken(marker)) return true;
      // Preserve a definitive failure when its journal entry expires or a
      // read is unavailable. A bound cut can still acquire an owner or fail.
      if (evidence.state === "closed" || evidence.state === "recovered" || evidence.state === "given_up"
        || evidence.state === "not_interrupted" && row.state === "owed" && row.parkedAtCut && !row.obligationId && !report.discoveryOpen
        || row.state === "owed" && evidence.obligationId) Object.assign(row, evidence);
      else if (evidence.backfill) row.backfill = evidence.backfill;
    }
    if (this.active && (before !== JSON.stringify(report.rows)
      || JSON.stringify(current) !== JSON.stringify(summarizeInventory(report, "all")))) {
      withFileTransactionAttempt(compactFile(this.dir, id), "deployment work receipt is busy", () => {
        if (binding === fileToken(marker) && version === fileToken(file)) saveObservation(this.dir, id, report);
      });
    }
    return report.rows.some(eligible);
  }

  private async observe(id: string) {
    const marker = pendingFile(this.dir, id);
    const markerVersion = fileToken(marker);
    const { verdict: last, nextCutAt } = readPending(this.dir, id);
    const deadline = Date.parse(last.deadlineAt);
    const expire = () => workAtDeadline(this.dir, id, last, this.evidence).settledAt ? null : 1000;
    if (this.now() >= deadline) return expire();
    const file = join(this.dir, inventoryName(id));
    const version = fileToken(file);
    const report = readInventory(this.dir, id);
    if (report.cutAt !== last.cutAt || report.deadlineAt !== last.deadlineAt) return deadline - this.now();
    const before = JSON.stringify(report);
    mergeHandoff(this.dir, report);
    if (!report.settledAt) {
      const from = successorStart(this.dir, report);
      const budgetEnd = Math.min(deadline, this.now() + SAMPLE_MS);
      for (const [index, row] of report.rows.entries()) {
        if (index && index % 8 === 0) await yieldTurn();
        if (!this.active) return null;
        if (this.now() >= deadline) return expire();
        if (row.state !== "owed") continue;
        const result = this.recovery(row, report, Math.min(nextCutAt ?? Infinity, deadline), from, budgetEnd);
        const { workingFrom, ...evidence } = result instanceof Promise ? await result : result;
        if (result instanceof Promise && (!this.active || fileToken(marker) !== markerVersion)) return null;
        Object.assign(row, evidence, { workingAt: workingFrom ? this.now() : undefined });
      }
      if (!report.discoveryOpen && report.rows.every(row => row.state !== "owed") && (this.evidence.cutsFinal?.() ?? true)) report.settledAt = new Date(this.now()).toISOString();
    }
    if (this.now() >= deadline) return expire();
    if (before !== JSON.stringify(report) || report.settledAt
      || JSON.stringify(summarizeInventory(report, "all")) !== JSON.stringify(readCompact(this.dir, id))) {
      withFileTransactionAttempt(compactFile(this.dir, id), "deployment work receipt is busy", () => {
        if (fileToken(marker) !== markerVersion || fileToken(file) !== version || this.now() >= deadline) return;
        saveObservation(this.dir, id, report);
      });
    }
    return existsSync(marker) ? deadline - this.now() : null;
  }
}
