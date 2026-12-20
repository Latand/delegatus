import type { WorkCutMode } from "./protectedWorkInventory";
import type { DeploymentWorkVerdict } from "@/lib/runtime/contracts";
import { recoverCheckoutDeployments, settleCheckoutDeployment } from "./deployments";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { endRestartGate, restartGateFile } from "./restartGate";
import { releaseDrain, writeDrain } from "./drain";
import { launcherControlFile, publishLauncherRequest, type LauncherRecord } from "./launcher";
import { switchDeadline, SWITCH_OVERRUN } from "../../../bin/launcher-deadline.mjs";
export interface ApplyIntent {
  protectedWork?: DeploymentWorkVerdict;
  requestId: string; target: string; releasePointer?: string; rollbackPointer: string | null; launcherPid: number; launcherIdentity: string | null;
  /** What the launcher, web and the runtime host served when the apply began.
      The three need not agree with each other or with the pointer: a checkout
      whose HEAD moved past its pointer, a checkout launcher over a release and
      a web that fell back are states the product itself creates. */
  rollbackLauncherRevision?: string | null;
  rollbackWebRevision?: string | null; rollbackHostRevision?: string | null; rollbackPackage?: { root: string; version: string };
  autoGateId?: string; switchedAt?: string; switchDeadlineAt?: number; switchCompletedAt?: string; switchOverrun?: string; admissionRefused?: boolean; externalRestart?: boolean; trigger: "operator" | "seat" | "auto"; deploymentId?: string; startedAt: string;
  state: "building" | "ready" | "switching" | "done" | "failed"; rolledBack: boolean; detail?: string;
}
export function writeAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 }); renameSync(temporary, file);
}
export class ApplyController {
  current: ApplyIntent | null = null;
  constructor(private readonly directory: string, private readonly captureWork?: (id: string, mode: WorkCutMode) => DeploymentWorkVerdict,
    private readonly now: () => number = Date.now) {
    try { const value = JSON.parse(readFileSync(join(directory, "apply.json"), "utf8"));
      if (typeof value.requestId !== "string" || !/^[a-f0-9]{40}$/.test(value.target)) throw new Error("Invalid apply intent");
      this.current = value;
      // A terminal bootstrap or older launcher can cross the switch without a
      // Viewer dispatch. A successor cannot reconstruct a missing census.
      if (value.deploymentId && value.state === "switching" && !value.protectedWork && this.captureWork) {
        this.patch({ protectedWork: this.captureWork(value.deploymentId, "unknown") });
      }
      if (value.state === "building") { this.restoreUntaken(); this.patch({ state: "failed", detail: "The Viewer stopped during the build" }); }
    } catch (error) { if (existsSync(join(directory, "apply.json"))) throw error; }
    recoverCheckoutDeployments(directory, this.current);
  }
  begin(record: LauncherRecord, target: string, trigger: ApplyIntent["trigger"], deploymentId?: string, options: { rollbackPointer?: string | null; rollbackRevision?: string | null; state?: "building" | "ready"; autoGateId?: string } = {}): void {
    if (this.current && ["building", "ready", "switching"].includes(this.current.state)) throw new Error("An apply is already active");
    this.current = { requestId: randomUUID(), target, releasePointer: record.releasePointer, trigger, deploymentId, rollbackPointer: options.rollbackPointer !== undefined ? options.rollbackPointer : existsSync(record.releasePointer) ? readFileSync(record.releasePointer, "utf8") : null,
      rollbackLauncherRevision: record.launcher.revision ?? null,
      rollbackWebRevision: options.rollbackRevision !== undefined ? options.rollbackRevision : record.web.revision,
      rollbackHostRevision: options.rollbackRevision !== undefined ? options.rollbackRevision : record.runtimeHost.revision,
      launcherPid: record.launcher.pid, launcherIdentity: record.launcher.startIdentity, state: options.state ?? "building", autoGateId: options.autoGateId, rolledBack: false, startedAt: new Date().toISOString() };
    if (!record.checkout && record.installRoot) {
      try { const version = JSON.parse(readFileSync(join(record.installRoot, "package.json"), "utf8")).version;
        if (typeof version === "string") this.current.rollbackPackage = { root: record.installRoot, version };
      } catch { /* A package without its manifest cannot prove a legacy rollback. */ }
    }
    this.save();
  }
  patch(patch: Partial<ApplyIntent>): void {
    if (!this.current) return;
    // All Viewer dispatches share this boundary, including external restarts.
    // A recovered switch keeps the original expiry even if a writer supplies
    // another switchedAt timestamp.
    if (patch.state === "switching") {
      if (this.current.deploymentId && !this.current.protectedWork && this.captureWork) {
        patch = { ...patch, protectedWork: this.captureWork(this.current.deploymentId, "switch") };
      }
      const switchedAt = this.current.switchedAt ?? patch.switchedAt ?? new Date(this.now()).toISOString();
      patch = { ...patch, switchedAt,
        switchDeadlineAt: this.current.switchDeadlineAt ?? switchDeadline({ ...this.current, ...patch, switchedAt }) };
    }
    if (this.captureWork && this.current.deploymentId && (!this.current.protectedWork || patch.admissionRefused) && !patch.protectedWork
      && (patch.state === "failed" || patch.state === "done")) {
      patch = { ...patch, protectedWork: this.captureWork(this.current.deploymentId, patch.state === "done" ? "unknown" : "no-restart") };
    }
    this.current = { ...this.current, ...patch }; this.save();
  }
  private save(): void { writeAtomic(join(this.directory, "apply.json"), this.current); if (this.current) settleCheckoutDeployment(this.directory, this.current); }
  restoreUntaken(record?: LauncherRecord): void {
    const intent = this.current;
    const file = record?.releasePointer ?? intent?.releasePointer;
    if (!intent || !file || !existsSync(file)) return;
    const pointer = JSON.parse(readFileSync(file, "utf8"));
    if (pointer.sha !== intent.target) return;
    if (intent.rollbackPointer === null) rmSync(file, { force: true });
    else { const temporary = `${file}.${process.pid}.tmp`; writeFileSync(temporary, intent.rollbackPointer, { mode: 0o600 }); renameSync(temporary, file); }
  }
  send(record: LauncherRecord, autoGateId?: string): void {
    const intent = this.current;
    if (!intent || record.launcher.relaunch !== 1 || record.launcher.pid !== intent.launcherPid
      || record.launcher.startIdentity !== intent.launcherIdentity) throw new Error("The launcher must be upgraded before applying this release");
    if (existsSync(record.requestFile)) throw new Error("A launcher request is already pending");
    if (!autoGateId) writeDrain(join(this.directory, "auto-drain.json"), { id: intent.requestId, target: intent.target, since: intent.startedAt, until: Date.now() + 10 * 60_000, persistent: true });
    rmSync(`${record.requestFile}.result.json`, { force: true });
    this.patch({ state: "switching", externalRestart: false });
    try {
      publishLauncherRequest(record.requestFile, { requestId: intent.requestId, role: "relaunch", target: intent.target,
        rollbackPointer: intent.rollbackPointer, requestedAt: intent.startedAt, ...(autoGateId ? { autoGateId } : {}) });
    } catch (error) {
      this.restoreUntaken(record);
      this.patch({ state: "failed", admissionRefused: true, detail: "The launcher request could not be published" });
      this.releaseAdmission(record, intent);
      throw error;
    }
  }
  observe(record: LauncherRecord, hostHealthy = true, now = Date.now()): "done" | "failed" | null {
    const initial = this.current;
    if (!initial || !["ready", "switching", "done", "failed"].includes(initial.state)) return null;
    let intent: ApplyIntent = initial;
    let result: { requestId?: string; target?: string; state?: string; detail?: string; previousEntry?: string; switchOverrun?: string; completedAt?: string } | null = null;
    try { result = JSON.parse(readFileSync(`${record.requestFile}.result.json`, "utf8")); } catch { /* no terminal admission result */ }
    const sameLauncher = record.launcher.pid === intent.launcherPid && record.launcher.startIdentity === intent.launcherIdentity;
    const trialFile = launcherControlFile(record.requestFile, "trial");
    let trial: { requestId?: string; target?: string; rollbackPointer?: string | null; state?: string; detail?: string; previousEntry?: string; switchOverrun?: string } | null = null;
    try { trial = JSON.parse(readFileSync(trialFile, "utf8")); } catch { /* no readable trial */ }
    if (intent.state === "switching") {
      const reported = [trial, result].find(value => value?.requestId === intent!.requestId && value.target === intent!.target && value.switchOverrun)?.switchOverrun;
      const completedAt = Date.parse(intent.switchCompletedAt ?? (result?.requestId === intent.requestId && result.target === intent.target && result.state === "done"
        ? result.completedAt ?? "" : ""));
      const overdue = intent.switchedAt && now >= switchDeadline(intent)
        && !(Number.isFinite(completedAt) && completedAt < switchDeadline(intent));
      const overrun = intent.switchOverrun ?? reported ?? (overdue ? SWITCH_OVERRUN : undefined);
      if (overrun && intent.switchOverrun !== overrun) {
        this.patch({ switchOverrun: overrun, detail: overrun });
        intent = this.current!;
      }
    }
    const coherentRollback = (requirePointer = true): boolean => {
      if (!hostHealthy || (record.launcher.state && record.launcher.state !== "healthy")
        || record.web.state !== "healthy" || record.runtimeHost.state !== "healthy") return false;
      let rollbackRevision: string | null = null;
      try { rollbackRevision = JSON.parse(intent.rollbackPointer ?? "null")?.sha?.slice(0, 7) ?? null; } catch { /* An unpublished release uses captured serving revisions. */ }
      const pointerRestored = intent.rollbackPointer === null ? !existsSync(record.releasePointer)
        : existsSync(record.releasePointer) && readFileSync(record.releasePointer, "utf8") === intent.rollbackPointer;
      let packageRestored = false;
      if (!record.checkout && intent.rollbackPointer === null && intent.rollbackPackage
        && (sameLauncher && record.installRoot === intent.rollbackPackage.root
          || trial?.previousEntry === join(intent.rollbackPackage.root, "bin", "cli.mjs")
          || result?.requestId === intent.requestId && result.target === intent.target && result.state === "rolled-back"
            && result.previousEntry === join(intent.rollbackPackage.root, "bin", "cli.mjs"))
        && (!record.installRoot || record.installRoot === intent.rollbackPackage.root)
        && intent.rollbackWebRevision === null && intent.rollbackHostRevision === null) {
        try { packageRestored = JSON.parse(readFileSync(join(intent.rollbackPackage.root, "package.json"), "utf8")).version === intent.rollbackPackage.version; } catch { /* Missing or changed package cannot settle. */ }
      }
      if (requirePointer && !pointerRestored) return false;
      // Two states are the previous one. Processes that were never stopped
      // still serve what each served when the apply began. Processes that were
      // restarted serve the release the restored pointer selects.
      const web = record.web.revision, host = record.runtimeHost.revision;
      const captured = web === (intent.rollbackWebRevision ?? null) && host === (intent.rollbackHostRevision ?? null)
        && (packageRestored || !!web && !!host);
      const selected = !!rollbackRevision && web === rollbackRevision && host === rollbackRevision;
      if (!captured && !selected) return false;
      const launcher = record.launcher.revision;
      return !launcher || !!intent.rollbackLauncherRevision && launcher === intent.rollbackLauncherRevision || launcher.slice(0, 7) === web;
    };
    // A crash can follow the terminal intent write but precede hold release.
    // Verify the cold serving generation before releasing that same owner;
    // the terminal state and its receipt are never written a second time.
    if (intent.state === "done" || intent.state === "failed") {
      const targetServing = hostHealthy && record.launcher.state === "healthy" && record.web.state === "healthy"
        && record.runtimeHost.state === "healthy" && record.web.revision === intent.target.slice(0, 7)
        && record.runtimeHost.revision === intent.target.slice(0, 7)
        && (!record.launcher.revision || record.launcher.revision === intent.target);
      if (intent.state === "done" ? targetServing : coherentRollback() || !!(intent.switchOverrun || intent.switchCompletedAt) && targetServing) this.releaseAdmission(record, intent);
      return null;
    }
    // A first upgrade may return to a launcher predating the trial protocol.
    // Its healthy record carries no request ID; the owned trial, restored raw
    // pointer and independently checked serving processes establish rollback.
    if (intent.externalRestart && trial?.requestId === intent.requestId && trial.target === intent.target
      && trial.state === "rolled-back" && trial.rollbackPointer === intent.rollbackPointer && hostHealthy
      && (!record.launcher.state || record.launcher.state === "healthy")
      && (record.launcher.requestId == null || record.launcher.requestId === intent.requestId)
      && record.web.state === "healthy" && record.runtimeHost.state === "healthy") {
      if (coherentRollback()) {
        this.patch({ state: "failed", rolledBack: true, detail: intent.switchOverrun ?? trial.detail ?? "The replacement rolled back to the previous release" });
        this.releaseAdmission(record, intent); rmSync(trialFile, { force: true }); return "failed";
      }
    }
    const externalUntaken = intent.state === "switching" && intent.externalRestart && intent.switchedAt
      && now - Date.parse(intent.switchedAt) > 60_000 && sameLauncher && hostHealthy
      && (!record.launcher.state || record.launcher.state === "healthy")
      && record.web.state === "healthy" && record.runtimeHost.state === "healthy"
      && record.launcher.requestId !== intent.requestId;
    const untaken = intent.state === "switching" && !intent.externalRestart && intent.switchedAt
      && now - Date.parse(intent.switchedAt) > 30_000 && record.launcher.state === "healthy"
      && record.launcher.requestId !== intent.requestId && !existsSync(record.requestFile)
      && !existsSync(launcherControlFile(record.requestFile, "trial"));
    if ((result?.requestId === intent.requestId && result.state === "rejected") || untaken || externalUntaken) {
      // A pointer restore is allowed only when the verified source already
      // serves coherently. A cold candidate needs launcher recovery first.
      if (!coherentRollback(false)) return null;
      this.restoreUntaken(record);
      if (!coherentRollback()) return null;
      if (externalUntaken && trial?.requestId === intent.requestId) rmSync(trialFile, { force: true });
      this.patch({ state: "failed", admissionRefused: true, detail: intent.switchOverrun ?? result?.detail ?? "The launcher did not take the durable update request" });
      this.releaseAdmission(record, intent); return "failed";
    }
    const trialProtocol = record.launcher.relaunch === 1 || record.launcher.protocol === "delegatus-launcher-relaunch-v1";
    const bootstrap = intent.state === "ready" && trialProtocol && record.launcher.state === "healthy" && hostHealthy
      && (record.launcher.pid !== intent.launcherPid || record.launcher.startIdentity !== intent.launcherIdentity);
    const successor = !sameLauncher && trialProtocol && record.launcher.state === "healthy" && hostHealthy;
    if (!bootstrap && (record.launcher.requestId !== intent.requestId || (!sameLauncher && !successor))) return null;
    const error = record.launcher.error;
    if (error?.kind === "fell-back") {
      if (!coherentRollback()) return null;
      this.patch({ state: "failed", rolledBack: true, detail: intent.switchOverrun ?? error.detail });
      this.releaseAdmission(record, intent); return "failed";
    }
    if (error && record.launcher.state === "healthy") {
      if (!coherentRollback(false)) return null;
      this.restoreUntaken(record);
      if (!coherentRollback()) return null;
      const detail = error.kind === "message" ? error.text : "The launcher refused the replacement";
      this.patch({ state: "failed", detail: intent.switchOverrun ?? detail });
      this.releaseAdmission(record, intent); return "failed";
    }
    if (!hostHealthy || record.launcher.state !== "healthy" || error || record.web.state !== "healthy" || record.runtimeHost.state !== "healthy"
      || record.launcher.revision && record.launcher.revision !== intent.target
      || record.web.revision !== intent.target.slice(0, 7) || record.runtimeHost.revision !== intent.target.slice(0, 7)) return null;
    const state = intent.switchOverrun ? "failed" : "done";
    this.patch({ state }); this.releaseAdmission(record, intent); return state;
  }
  private releaseAdmission(record: LauncherRecord, intent: ApplyIntent): void {
    // Consume only this settled request, after coherent serving verification.
    try {
      const request = JSON.parse(readFileSync(record.requestFile, "utf8"));
      if (request.requestId === intent.requestId && request.target === intent.target) rmSync(record.requestFile, { force: true });
    } catch { /* Missing, unreadable or foreign requests keep their custody. */ }
    releaseDrain(join(this.directory, "auto-drain.json"), intent.requestId);
    if (intent.autoGateId) endRestartGate(restartGateFile(record.requestFile), intent.autoGateId);
  }

  /** Cancel a policy-disabled ready apply only while its original healthy
      launcher still serves the captured source and no handoff was published. */
  cancelSuppressedReady(record: LauncherRecord, detail: string, hostHealthy: boolean): boolean {
    const intent = this.current;
    if (!intent || intent.state !== "ready") return false;
    const trialFile = launcherControlFile(record.requestFile, "trial");
    if (!hostHealthy || record.launcher.pid !== intent.launcherPid
      || record.launcher.startIdentity !== intent.launcherIdentity || record.launcher.state !== "healthy"
      || record.launcher.requestId === intent.requestId || existsSync(record.requestFile) || existsSync(trialFile)
      || record.web.state !== "healthy" || record.runtimeHost.state !== "healthy"
      || record.web.revision !== (intent.rollbackWebRevision ?? null)
      || record.runtimeHost.revision !== (intent.rollbackHostRevision ?? null)
      || intent.rollbackLauncherRevision != null && record.launcher.revision !== intent.rollbackLauncherRevision) return false;
    this.restoreUntaken(record);
    this.patch({ state: "failed", admissionRefused: true, detail });
    this.releaseAdmission(record, intent);
    return true;
  }

}
