import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentWorkVerdict, ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import type { ApplyIntent } from "./apply";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { compactWorkVerdict, readInventory, recordedProcessGone, summarizeInventory, validWorkItems, workPreview, workRowId,
  type WorkRow } from "./protectedWorkInventory";
import { compactFile, readCompact, saveObservation, workAtDeadline } from "./protectedWorkStore";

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
  const incomplete = () => work.items.length !== work.owed + work.givenUp + work.recovered + (work.closed ?? 0);
  const legacy = work.state === "needs_decision" && work.items.some(item =>
    (item.state === "owed" || item.state === "given_up") && !item.rowId);
  if (latest?.cutAt !== cut.cutAt || incomplete() || legacy) {
    try {
      const report = readInventory(directory, id);
      if (report.cutAt === cut.cutAt && (!work.settledAt || report.settledAt === work.settledAt)) work = summarizeInventory(report, "all");
    } catch { /* The last durable receipt still owns the deadline. */ }
  }
  if (incomplete()) {
    work = { ...work, state: work.settledAt ? "needs_decision" : "observing",
      inventoryError: work.inventoryError ?? "The deployment work list is incomplete" };
  }
  return compactWorkVerdict(work);
}

type CloseWork = Pick<NonNullable<WorkRow["closure"]>, "rowId" | "clientRequestId" | "writer"> & {
  deploymentId: string;
  reason: string;
};

/** The MCP binding supplies the authenticated writer. Serialize with deadline
 * settlement and late recovery. Never change serving status or the journal. */
export function closeDeploymentWork(directory: string, input: CloseWork, assertCaller?: () => void):
  { error: string } | { deploymentId: string; rowId: string; state: "closed"; reason: string; closedAt: string } {
  const { deploymentId, rowId, clientRequestId, writer } = input;
  const reason = input.reason.trim();
  if (!reason || reason.length > 500 || !clientRequestId.trim() || !/^work_[a-f0-9]{32}$/.test(rowId)
    || !/^[A-Za-z0-9_-]{1,128}$/.test(deploymentId)) return { error: "Invalid deployment, row or closure reason" };
  const file = compactFile(directory, deploymentId);
  return withFileTransactionAttempt(file, "deployment work receipt is busy", () => {
    const status = storedCheckoutDeployments(directory).find(entry => entry.deploymentId === deploymentId);
    const cut = status?.protectedWork;
    if (!status?.terminal || !cut || cut.noRestart) return { error: "No terminal checkout deployment with protected work" };
    const report = readInventory(directory, deploymentId);
    if (!report.settledAt || report.noRestart || report.cutAt !== cut.cutAt) return { error: "Deployment work is unsettled or changed" };
    const prior = report.rows.find(row => row.closure?.clientRequestId === clientRequestId
      && row.closure.writer.kind === writer.kind && row.closure.writer.conversationId === writer.conversationId);
    if (prior?.closure) {
      if (prior.closure.rowId !== rowId || prior.reason !== reason || prior.state !== "closed") {
        return { error: "Closure request already used for a different decision" };
      }
      assertCaller?.();
      return { deploymentId, rowId, state: "closed", reason, closedAt: prior.closure.at };
    }
    const row = report.rows.find((item, index) => (item.state === "owed" || item.state === "given_up")
      && workRowId(report, item, index) === rowId);
    if (!row || row.state !== "owed" && row.state !== "given_up") return { error: "Deployment work row changed or already settled" };
    // A lost binding leaves the stage and its engine in separate census rows.
    // Check every possible owner, even one whose own row has already settled.
    const hosts = row.hostKey === null && row.stage && !row.process && !row.obligationId
      ? report.rows.filter(host => host.hostKey && (host.hostKey === row.attemptKey || row.conversationId
        && (host.conversationId === row.conversationId || host.historicalConversationId === row.conversationId)))
      : [row];
    if (!hosts.length || !hosts.every(recordedProcessGone)) return { error: "The recorded process may still be alive" };
    assertCaller?.();
    const closedAt = new Date().toISOString();
    row.closure = { rowId, clientRequestId, writer, at: closedAt, previous: { state: row.state, reason: row.reason } };
    row.state = "closed";
    row.watching = false;
    row.reason = reason;
    // A crash between the two writes must leave readers using the durable
    // inventory instead of an older settled receipt.
    rmSync(file, { force: true });
    saveObservation(directory, deploymentId, report);
    return { deploymentId, rowId, state: "closed", reason, closedAt };
  });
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
