import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DeploymentWorkVerdict } from "@/lib/runtime/contracts";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { FileTransactionAdmissionError, withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { checkoutWorkEvidence } from "./protectedWorkEvidence";
import { SAMPLE_MS, deadUnboundHost, inventoryName, readInventory, summarizeInventory, validWorkItems, type CutIdentity, type WorkInventory } from "./protectedWorkInventory";

export const pendingDirectory = (dir: string) => join(dir, "protected-work", "pending");
export const pendingFile = (dir: string, id: string) => join(pendingDirectory(dir), encodeURIComponent(id) + ".json");
export const compactFile = (dir: string, id: string) => join(dir, "protected-work", "receipts", encodeURIComponent(id) + ".json");
export type PendingWork = { generation?: string; verdict: DeploymentWorkVerdict; nextCutAt?: number };

export function pendingIds(dir: string): string[] {
  try {
    return readdirSync(pendingDirectory(dir)).filter(name => name.endsWith(".json") && !name.startsWith("."))
      .map(name => decodeURIComponent(name.slice(0, -5)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function readPending(dir: string, id: string): PendingWork {
  try {
    const marker: PendingWork = JSON.parse(readFileSync(pendingFile(dir, id), "utf8"));
    if (!Number.isFinite(Date.parse(marker.verdict.deadlineAt))) throw new Error("Invalid deadline");
    return marker;
  } catch {
    const report = readInventory(dir, id);
    return { verdict: summarizeInventory(report), nextCutAt: Date.parse(report.cutAt) };
  }
}

export function readCompact(dir: string, id: string): DeploymentWorkVerdict | undefined {
  try {
    const receipt = JSON.parse(readFileSync(compactFile(dir, id), "utf8"));
    if (receipt.inventory === `self-update/${inventoryName(id)}` && validWorkItems(receipt)
      && ["observing", "recovered", "needs_decision", "closed"].includes(receipt.state)
      && Number.isFinite(Date.parse(receipt.deadlineAt))) return receipt;
  } catch { /* The individual inventory can repair a damaged compact copy. */ }
}

export function saveObservation(dir: string, id: string, report: WorkInventory) {
  writeJsonDurably(join(dir, inventoryName(id)), report, { space: 0 });
  const verdict = summarizeInventory(report, "all");
  writeJsonDurably(compactFile(dir, id), verdict, { space: 0 });
  if (verdict.settledAt) rmSync(pendingFile(dir, id), { force: true });
  return verdict;
}

/** All terminal readers and the sampler use the same per-deployment writer.
    A busy reader returns the last observing receipt and retries on its next read. */
export function workAtDeadline(dir: string, id: string, last: DeploymentWorkVerdict, evidence = checkoutWorkEvidence()) {
  try {
    return withFileTransactionAttempt(compactFile(dir, id), "deployment work receipt is busy", () => {
      const current = readCompact(dir, id);
      if (current?.settledAt) {
        rmSync(pendingFile(dir, id), { force: true });
        return current;
      }
      let report: WorkInventory;
      try {
        report = readInventory(dir, id);
        if (report.cutAt !== last.cutAt) throw new Error("Cut identity changed");
      } catch {
        const failed = { ...(current ?? last), state: "needs_decision" as const, settledAt: last.deadlineAt,
          inventoryError: "The durable cut inventory is unreadable" };
        writeJsonDurably(compactFile(dir, id), failed, { space: 0 });
        rmSync(pendingFile(dir, id), { force: true });
        return failed;
      }
      if (!report.settledAt) {
        try { mergeHandoff(dir, report); }
        catch { report.inventoryError = "The release handoff inventory is unreadable"; }
        // A recent sample only selects rows to recheck. A handoff or a failed
        // continuation may have arrived after the last live turn.
        const deadline = Date.parse(report.deadlineAt);
        for (const row of report.rows) {
          if (row.state !== "owed" || !row.workingAt || row.workingAt < deadline - 2 * SAMPLE_MS) continue;
          try {
            const { workingFrom, ...current } = evidence.read(row, Date.parse(report.cutAt), deadline, false);
            Object.assign(row, current, workingFrom
              ? { state: "recovered", reason: "The restored stage was still at work when the window ended" }
              : undefined);
          } catch { row.reason = "Recovery evidence is unavailable"; }
        }
        // A status read may reach the deadline before the sampler runs.
        for (const row of report.rows) Object.assign(row, deadUnboundHost(row));
        report.settledAt = report.deadlineAt;
        if (report.discoveryOpen) report.inventoryError ??= "The release handoff was not confirmed before the deadline";
      }
      return saveObservation(dir, id, report);
    });
  } catch (error) {
    if (error instanceof FileTransactionAdmissionError) return last;
    throw error;
  }
}

export function handoffDirectory(dir: string, id: string) {
  return join(dir, "protected-work", "handoffs", "deployment-" + encodeURIComponent(id));
}

/** Runs until the inventory settles: a cut found after the seal, for a row the
    seal left undecided, still reaches its row. */
export function mergeHandoff(dir: string, report: WorkInventory) {
  if (report.settledAt) return;
  const path = handoffDirectory(dir, report.deploymentId);
  if (!existsSync(path)) return;
  // Read the seal before listing. A writer that closes during this read
  // leaves discovery open for one more complete pass.
  const sealed = existsSync(join(path, "closed.json"));
  const byHost = new Map<string, WorkInventory["rows"]>();
  const byStage = new Map<string, WorkInventory["rows"][number]>();
  const turns = new Map<string, WorkInventory["rows"][number]>();
  const indexed = new Set<string>();
  const hostIdentity = (row: WorkInventory["rows"][number]) => JSON.stringify([row.conversationId, row.hostKey, row.claimEpoch]);
  const stageIdentity = (row: WorkInventory["rows"][number]) => JSON.stringify([row.conversationId, row.stage?.pipelineId, row.stage?.stageId, row.stage?.attempt]);
  const index = (row: WorkInventory["rows"][number]) => {
    if (row.turnRef) turns.set(JSON.stringify([row.hostKey, row.claimEpoch, row.turnRef]), row);
    if (row.obligationId) indexed.add(row.obligationId);
    if (!row.hostKey && row.stage) byStage.set(stageIdentity(row), row);
    if (!row.hostKey) return;
    const key = hostIdentity(row);
    const group = byHost.get(key) ?? [];
    group.push(row);
    byHost.set(key, group);
  };
  report.rows.forEach(index);
  for (const name of readdirSync(path)) {
    if (name.endsWith(".completed")) {
      try {
        const { hostKey, epoch, turnRef } = JSON.parse(readFileSync(join(path, name), "utf8"));
        const row = turns.get(JSON.stringify([hostKey, epoch, turnRef]));
        if (row) row.completedAtHandoff = true;
      } catch { report.inventoryError = "A terminal turn record is unreadable"; }
      continue;
    }
    if (name.endsWith(".undecided")) {
      try {
        const identity: CutIdentity = JSON.parse(readFileSync(join(path, name), "utf8"));
        if (!identity.conversationId || !identity.hostKey) throw new Error("Invalid handoff identity");
        const undecided = { ...identity, obligationId: null, undecidedAtHandoff: true as const,
          state: "owed" as const, reason: "Awaiting restart cut recognition" };
        const group = byHost.get(hostIdentity(undecided));
        if (!group) {
          report.rows.push(undecided);
          index(undecided);
        } else for (const row of group) {
          // Once per row: startup releasing it later settles it again.
          if (row.undecidedAtHandoff) continue;
          row.undecidedAtHandoff = true;
          if (row.state === "not_interrupted") Object.assign(row, { state: undecided.state, reason: undecided.reason });
        }
      } catch { report.inventoryError = "An undecided handoff row is unreadable"; }
      continue;
    }
    if (!name.endsWith(".json") || name.startsWith(".") || name === "closed.json") continue;
    try {
      const cut: WorkInventory["rows"][number] = JSON.parse(readFileSync(join(path, name), "utf8"));
      if (!cut.obligationId || name !== encodeURIComponent(cut.obligationId) + ".json" || !cut.conversationId || !cut.hostKey) {
        throw new Error("Invalid handoff identity");
      }
      if (indexed.has(cut.obligationId)) continue;
      indexed.add(cut.obligationId);
      const prior = byHost.get(hostIdentity(cut))?.find(row => !row.obligationId && (!row.turnRef || !cut.turnRef || row.turnRef === cut.turnRef))
        ?? (cut.stage && byStage.get(stageIdentity(cut)));
      if (prior && !prior.obligationId) {
        Object.assign(prior, { ...cut, workingAt: undefined, turnRef: cut.turnRef ?? prior.turnRef, stage: prior.stage ?? cut.stage,
          owner: prior.stage || prior.reviewer ? prior.owner : cut.owner, process: prior.process ?? cut.process });
      } else {
        report.rows.push(cut);
        index(cut);
      }
    } catch { report.inventoryError = "A release handoff record is unreadable"; }
  }
  if (sealed && report.discoveryOpen) {
    report.discoveryOpen = false;
    try {
      if (JSON.parse(readFileSync(join(path, "closed.json"), "utf8")).complete === true) return;
    } catch { /* An unreadable seal cannot confirm complete discovery. */ }
    report.inventoryError ??= "The release handoff inventory is incomplete";
  }
}
