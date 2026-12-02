import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessIdentity } from "@/lib/processIdentity";
import type { DeploymentWorkItem, DeploymentWorkVerdict } from "@/lib/runtime/contracts";

export const PROTECTED_WORK_BUDGET_MS = 5 * 60_000;
const SAMPLE_ITEMS = 4;
export type CutIdentity = Pick<DeploymentWorkItem, "conversationId" | "hostKey" | "stage" | "owner"> & {
  process?: ProcessIdentity | null;
  reviewer?: { flowId: string; round: number | null };
  claimEpoch: number | null;
  turnRef: string | null;
  /** An idle predecessor can still produce a startup cut, e.g. for background work. */
  watching: boolean;
};

export interface WorkRow extends CutIdentity {
  obligationId: string | null;
  state: DeploymentWorkItem["state"] | "not_interrupted";
  reason: string;
}

export type WorkCutMode = "switch" | "no-restart" | "unknown";

export interface WorkInventory {
  deploymentId: string;
  noRestart?: true;
  generation: string;
  cutAt: string;
  deadlineAt: string;
  settledAt: string | null;
  inventoryError?: string;
  rows: WorkRow[];
}

export function inventoryName(id: string) {
  return `protected-work/${encodeURIComponent(id)}.json`;
}

export function summarizeInventory(report: WorkInventory): DeploymentWorkVerdict {
  const members = report.rows.filter((row): row is WorkRow & { state: DeploymentWorkItem["state"] } => row.state !== "not_interrupted");
  const recovered = members.filter(row => row.state === "recovered").length;
  const givenUp = members.filter(row => row.state === "given_up").length;
  const owed = members.length - recovered - givenUp;
  const sample = members.filter(row => row.state !== "recovered").slice(0, SAMPLE_ITEMS);
  if (sample.length < SAMPLE_ITEMS) sample.push(...members.filter(row => row.state === "recovered").slice(0, SAMPLE_ITEMS - sample.length));
  return {
    ...(report.noRestart ? { noRestart: true } : {}),
    state: !report.settledAt ? "observing" : owed || givenUp || report.inventoryError ? "needs_decision" : "recovered",
    cutAt: report.cutAt, deadlineAt: report.deadlineAt, settledAt: report.settledAt,
    recovered, owed, givenUp, ...(report.inventoryError ? { inventoryError: report.inventoryError } : {}),
    items: sample.map(({ conversationId, hostKey, stage, owner, state, reason }) => ({ conversationId, hostKey, stage, owner, state, reason })),
    inventory: `self-update/${inventoryName(report.deploymentId)}`,
  };
}

export function readInventory(dir: string, id: string): WorkInventory {
  const record: WorkInventory = JSON.parse(readFileSync(join(dir, inventoryName(id)), "utf8"));
  if (record.deploymentId !== id || typeof record.generation !== "string" || !Array.isArray(record.rows)
    || record.rows.some(row => !row || !["owed", "recovered", "given_up", "not_interrupted"].includes(row.state)
      || typeof row.reason !== "string" || !["pipeline controller", "structured startup", "review flow", "operator"].includes(row.owner))
    || record.settledAt !== null && !Number.isFinite(Date.parse(record.settledAt))
    || !Number.isFinite(Date.parse(record.cutAt)) || Date.parse(record.deadlineAt) !== Date.parse(record.cutAt) + PROTECTED_WORK_BUDGET_MS) {
    throw new Error("Invalid protected-work inventory");
  }
  return record;
}
