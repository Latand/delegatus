import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cachedJsonFile } from "@/lib/state/cachedJsonFile";
import type { DeploymentWorkVerdict, ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import type { ApplyIntent } from "./apply";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { readInventory, summarizeInventory } from "./protectedWorkInventory";

function storedCheckoutDeployments(directory: string): ViewerDeploymentStatus[] {
  const file = join(directory, "deployments.json");
  if (!existsSync(file)) return [];
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || rows.some(row => typeof row.deploymentId !== "string" || typeof row.idempotencyKey !== "string")) throw new Error("The checkout deployment ledger is unreadable");
  return rows;
}
// Observations have their own writer. In particular a launcher rollback can
// replace deployments.json while a successor is publishing a work verdict.
export const workVerdictsFile = (dir: string) => join(dir, "protected-work.json");
const workVerdicts = cachedJsonFile<Record<string, DeploymentWorkVerdict>>(raw => {
  if (!raw) throw new Error("Protected-work verdict index is unavailable");
  const index = JSON.parse(raw);
  if (!index || typeof index !== "object" || Array.isArray(index)) throw new Error("Invalid protected-work verdict index");
  return index;
}, "self-update.protected-work");

export function readWorkVerdicts(dir: string): Record<string, DeploymentWorkVerdict> {
  const file = workVerdictsFile(dir);
  return existsSync(file) ? workVerdicts.read(file) : {};
}

/** The deadline is durable even while the observing Viewer is down. The next
    observer materializes exactly this verdict from its last saved evidence. */
export function checkoutDeployments(directory: string, now: number | null = Date.now()): ViewerDeploymentStatus[] {
  const rows = storedCheckoutDeployments(directory);
  if (!rows.some(row => row.protectedWork?.state === "observing")) return rows;
  let index: Record<string, DeploymentWorkVerdict>;
  try { index = readWorkVerdicts(directory); } catch { index = {}; }
  return rows.map(row => {
    const cut = row.protectedWork;
    if (cut?.state !== "observing") return row;
    const latest = index[row.deploymentId];
    const work = latest?.cutAt === cut.cutAt && latest.deadlineAt === cut.deadlineAt ? latest : cut;
    if (work.state !== "observing" || now === null || now < Date.parse(work.deadlineAt)) return { ...row, protectedWork: work };
    // The full inventory commits first. A crash before the compact write must
    // not send a seat a stale decision at the deadline.
    try {
      const report = readInventory(directory, row.deploymentId);
      if (report.cutAt !== cut.cutAt || report.deadlineAt !== cut.deadlineAt) throw new Error("Cut identity changed");
      return { ...row, protectedWork: summarizeInventory({ ...report, settledAt: report.settledAt ?? report.deadlineAt }) };
    } catch {
      return { ...row, protectedWork: { ...work, state: "needs_decision", settledAt: work.deadlineAt,
        inventoryError: "The durable cut inventory is unreadable" } };
    }
  });
}
export function checkoutDeploymentByIdempotencyKey(directory: string, idempotencyKey: string): ViewerDeploymentStatus | null {
  const status = checkoutDeployments(directory).find(row => row.idempotencyKey === idempotencyKey
    || row.idempotencyKeys?.includes(idempotencyKey));
  if (!status) return null;
  const request = Array.isArray(status.idempotencyRequests)
    ? status.idempotencyRequests.find(row => row && row.idempotencyKey === idempotencyKey
      && typeof row.requestedRevision === "string")
    : undefined;
  return { ...status, idempotencyKey,
    requestedRevision: request?.requestedRevision ?? status.requestedRevision };
}
export function saveCheckoutDeployment(directory: string, status: ViewerDeploymentStatus): void {
  const rows = storedCheckoutDeployments(directory);
  const index = rows.findIndex(row => row.deploymentId === status.deploymentId);
  if (index < 0) rows.push(status);
  else rows[index] = { ...status, ...(rows[index].protectedWork ? { protectedWork: rows[index].protectedWork } : {}) };
  writeJsonDurably(join(directory, "deployments.json"), rows, { space: 0 });
}
export function settleCheckoutDeployment(directory: string, intent: ApplyIntent): void {
  if (!intent.deploymentId) return;
  const status = storedCheckoutDeployments(directory).find(row => row.deploymentId === intent.deploymentId);
  if (!status) throw new Error("The admitted checkout deployment is missing");
  const phase = intent.state === "done" ? "succeeded" : intent.state === "failed" ? intent.rolledBack ? "rolled-back" : "failed"
    : intent.state === "switching" ? "host-handoff" : "building";
  const terminal = ["done", "failed"].includes(intent.state);
  const cut = !status.protectedWork && intent.protectedWork;
  if (!cut && status.phase === phase && status.terminal === terminal && status.error === (intent.detail ?? null)) return;
  saveCheckoutDeployment(directory, { ...status, ...(cut ? { protectedWork: cut } : {}), phase, terminal, error: intent.detail ?? null,
    updatedAt: new Date().toISOString(), revisionNumber: status.revisionNumber + 1 });
}

/** A cold Viewer reconciles both sides of the receipt/apply persistence boundary. */
export function recoverCheckoutDeployments(directory: string, intent: ApplyIntent | null): void {
  if (intent?.deploymentId) settleCheckoutDeployment(directory, intent);
  for (const status of storedCheckoutDeployments(directory)) {
    if (status.terminal || status.deploymentId === intent?.deploymentId) continue;
    saveCheckoutDeployment(directory, { ...status, phase: "failed", terminal: true,
      error: "The Viewer stopped before persisting deployment ownership", updatedAt: new Date().toISOString(), revisionNumber: status.revisionNumber + 1 });
  }
}
