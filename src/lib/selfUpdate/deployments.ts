import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentWorkVerdict, ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import type { ApplyIntent } from "./apply";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { compactWorkVerdict, readInventory, summarizeInventory, validWorkItems, workPreview } from "./protectedWorkInventory";
import { readCompact, workAtDeadline } from "./protectedWorkStore";

function storedCheckoutDeployments(directory: string): ViewerDeploymentStatus[] {
  const file = join(directory, "deployments.json");
  if (!existsSync(file)) return [];
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || rows.some(row => typeof row.deploymentId !== "string" || typeof row.idempotencyKey !== "string")) throw new Error("The checkout deployment ledger is unreadable");
  return rows;
}
function deploymentWork(directory: string, id: string, cut: DeploymentWorkVerdict, now: number | null) {
  if (!validWorkItems(cut)) cut = workPreview(cut);
  if (cut.noRestart) return compactWorkVerdict(cut);
  const latest = readCompact(directory, id);
  let work = latest?.cutAt === cut.cutAt ? latest : cut;
  if (work.state === "observing" && now !== null && now >= Date.parse(work.deadlineAt)) {
    work = workAtDeadline(directory, id, work);
  }
  // Expand after settlement, which can add handoff rows at the deadline.
  if (latest?.cutAt !== cut.cutAt || work.items.length !== work.owed + work.givenUp + work.recovered) {
    try {
      const report = readInventory(directory, id);
      if (report.cutAt === cut.cutAt && (!work.settledAt || report.settledAt === work.settledAt)) work = summarizeInventory(report, "all");
    } catch { /* The last durable receipt still owns the deadline. */ }
  }
  if (work.items.length !== work.owed + work.givenUp + work.recovered) {
    work = { ...work, state: work.settledAt ? "needs_decision" : "observing",
      inventoryError: work.inventoryError ?? "The deployment work list is incomplete" };
  }
  return compactWorkVerdict(work);
}

export function checkoutDeployments(directory: string, now: number | null = Date.now()): ViewerDeploymentStatus[] {
  return storedCheckoutDeployments(directory).map(row => {
    const cut = row.protectedWork;
    if (!cut) return row;
    // Named lookups, admission and pagination select by serving metadata.
    // Only a receipt that actually gets returned needs its work file opened.
    let verdict: DeploymentWorkVerdict | undefined;
    return { ...row, get protectedWork() { return verdict ??= deploymentWork(directory, row.deploymentId, cut, now); } };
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
  const previous = rows[index]?.protectedWork;
  const work = previous && validWorkItems(previous) && !status.protectedWork?.noRestart ? previous : status.protectedWork;
  rows[index < 0 ? rows.length : index] = { ...status, ...(work && { protectedWork: workPreview(work) }) };
  writeJsonDurably(join(directory, "deployments.json"), rows, { space: 0 });
}
export function settleCheckoutDeployment(directory: string, intent: ApplyIntent): void {
  if (!intent.deploymentId) return;
  const status = storedCheckoutDeployments(directory).find(row => row.deploymentId === intent.deploymentId);
  if (!status) throw new Error("The admitted checkout deployment is missing");
  const phase = intent.state === "done" ? "succeeded" : intent.state === "failed" ? intent.rolledBack ? "rolled-back" : "failed"
    : intent.state === "switching" ? "host-handoff" : "building";
  const terminal = ["done", "failed"].includes(intent.state);
  const cut = (!status.protectedWork || !validWorkItems(status.protectedWork)
    || !status.protectedWork.noRestart && intent.protectedWork?.noRestart) && intent.protectedWork;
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
