import { readFileSync } from "node:fs";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { join } from "node:path";
import type { TailBackfill } from "@/lib/scanner/activity";
import type { ProcessIdentity } from "@/lib/processIdentity";
import type { DeploymentWorkItem, DeploymentWorkVerdict } from "@/lib/runtime/contracts";

export const PROTECTED_WORK_BUDGET_MS = 5 * 60_000;
export const SAMPLE_MS = 10_000;
export type CutIdentity = Pick<DeploymentWorkItem, "conversationId" | "hostKey" | "stage" | "owner"> & {
  process?: ProcessIdentity | null;
  attemptKey?: string;
  reviewer?: { flowId: string; round: number | null };
  claimEpoch: number | null;
  turnRef: string | null;
  /** The lane was already awaiting intervention when the census was taken,
      with an attempt that had not failed. */
  parkedAtCut?: true;
  /** The stage attempt had already failed when the census was taken, and its
      host was gone too: a turn left open on it was not cut by this switch. */
  goneAtCut?: true;
  /** An idle predecessor can still produce a startup cut, e.g. for background work. */
  watching: boolean;
};

export interface WorkRow extends CutIdentity {
  backfill?: TailBackfill;
  completedAtHandoff?: true;
  /** Startup could not decide this row when it sealed the handoff, or later. */
  undecidedAtHandoff?: true;
  /** The latest sample found the owed stage working or waiting on a live host. */
  workingAt?: number;
  obligationId: string | null;
  state: DeploymentWorkItem["state"] | "not_interrupted";
  reason: string;
}

export type WorkCutMode = "switch" | "no-restart" | "unknown";

export interface WorkInventory {
  deploymentId: string;
  noRestart?: true;
  discoveryOpen?: boolean;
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

const dischargeReasons = new Set(["the conversation no longer exists", "the conversation was superseded",
  "the conversation moved to another generation", "the orchestrator seat was rotated",
  "the interruption is too old to resume unattended", "the merger was explicitly stopped"]);

export function dischargeReason(value: string | null) {
  return value && dischargeReasons.has(value) ? value : "The recovery owner discharged the interruption";
}

/** Older inventories and embedded receipts stored the provider's raw refusal. */
export function compactWorkVerdict(verdict: DeploymentWorkVerdict): DeploymentWorkVerdict {
  return { ...verdict, items: verdict.items.map(item => {
    if (item.state !== "given_up" || dischargeReasons.has(item.reason)
      || ["The interruption continuation failed", "The recovery owner discharged the interruption", "The stage controller requires an operator decision",
        "The pipeline closed before the replacement received its turn"].includes(item.reason)
      || /^The interrupted attempt was (?:failed|skipped) without a report$/.test(item.reason)
      || /^Replacement attempt [0-9]{1,10} ended (?:failed|skipped|needs_decision) without confirmed delivery$/.test(item.reason)) return item;
    return { ...item, reason: "The interruption continuation failed" };
  }) };
}

export function validWorkItems(work: DeploymentWorkVerdict): boolean {
  return Array.isArray(work.items) && work.items.every(item => item && typeof item.reason === "string"
    && ["owed", "recovered", "given_up"].includes(item.state)
    && ["pipeline controller", "structured startup", "review flow", "operator"].includes(item.owner));
}

// Shared history and apply intents carry a fixed preview. Only the selected
// deployment expands its inventory for a caller.
const PREVIEW_SIZE = 4;
export function workPreview(work: DeploymentWorkVerdict): DeploymentWorkVerdict {
  if (!validWorkItems(work)) return { ...work, items: [], inventoryError: "The deployment work preview is unreadable" };
  return work.items.length <= PREVIEW_SIZE ? work : { ...work, items: work.items.slice(0, PREVIEW_SIZE) };
}

export function summarizeInventory(report: WorkInventory, detail: "preview" | "all" = "preview"): DeploymentWorkVerdict {
  const members = report.rows.filter((row): row is WorkRow & { state: DeploymentWorkItem["state"] } => row.state !== "not_interrupted");
  const recovered = members.filter(row => row.state === "recovered").length;
  const givenUp = members.filter(row => row.state === "given_up").length;
  const owed = members.length - recovered - givenUp;
  const ordered = [...members.filter(row => row.state !== "recovered"), ...members.filter(row => row.state === "recovered")];
  const items = detail === "all" ? ordered : ordered.slice(0, PREVIEW_SIZE);
  return compactWorkVerdict({
    ...(report.noRestart ? { noRestart: true } : {}),
    state: !report.settledAt ? "observing" : owed || givenUp || report.inventoryError ? "needs_decision" : "recovered",
    cutAt: report.cutAt, deadlineAt: report.deadlineAt, settledAt: report.settledAt,
    recovered, owed, givenUp, ...(report.inventoryError ? { inventoryError: report.inventoryError } : {}),
    items: items.map(({ conversationId, hostKey, stage, owner, state, reason }) => ({ conversationId, hostKey, stage, owner, state, reason })),
    inventory: `self-update/${inventoryName(report.deploymentId)}`,
  });
}

export function prepareWorkInventory(file: string, id: string, generation: string, now: number,
  capture: { identities: CutIdentity[]; inventoryError?: string }) {
  const report: WorkInventory = { deploymentId: id, generation, cutAt: new Date(now).toISOString(),
    deadlineAt: new Date(now + PROTECTED_WORK_BUDGET_MS).toISOString(), settledAt: null, discoveryOpen: true,
    inventoryError: capture.inventoryError, rows: capture.identities.map(identity => ({
      ...identity, state: "owed", obligationId: null,
      reason: identity.watching ? "Awaiting restart cut recognition" : "No recovery evidence for the captured turn",
    })) };
  writeJsonDurably(file, report, { space: 0 });
  // Prepare the second copy off the serving thread. Only the preview
  // crosses the worker pipe or enters the shared deployment history.
  const full = summarizeInventory(report, "all");
  const preview = workPreview(full);
  if (preview !== full) writeJsonDurably(file + ".receipt", full, { space: 0 });
  return preview;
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
