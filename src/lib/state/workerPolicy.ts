import type { WorkerLimitSource } from "@/lib/operator/workerLimit";

export type WorkerKind = "local" | "cloud" | "helper";
export type WorkerGrant = {
  version: 1;
  id: string;
  at: string;
  project: string;
  generation: string;
  kind: WorkerKind;
  readOnly: boolean;
  origin: "start" | "retry" | "recovery" | "adoption";
  limit: number;
  source: WorkerLimitSource;
  before: number;
  delta: 1;
  after: number;
  /** Subtotals after admission. Read-only and retained are overlapping subsets. */
  stages: number;
  helpers: number;
  readOnlyStages: number;
  retained: number;
  /** The same owner's abandoned predecessor whose slot this grant took over. */
  replaces?: string;
};
export type WorkerHold = {
  kind: "worker";
  reason: "capacity" | "predecessor" | "unavailable";
  since: string;
  retryAfter: string;
  running: number | null;
  limit: number | null;
};
export const workerWaitDetail = "waiting for a worker slot";

export function waitingForWorker(pipeline: { state: string; stateDetail?: string | null }) {
  return ["running", "needs_decision", "completed"].includes(pipeline.state) && pipeline.stateDetail?.startsWith(workerWaitDetail) === true;
}

export function isWorkerHold(value: unknown): value is WorkerHold {
  const wait = value as WorkerHold;
  return wait?.kind === "worker" && ["capacity", "predecessor", "unavailable"].includes(wait.reason)
    && Number.isFinite(Date.parse(wait.since)) && Number.isFinite(Date.parse(wait.retryAfter))
    && [wait.running, wait.limit].every(n => n === null || Number.isSafeInteger(n) && n >= 0);
}

export function isWorkerGrant(value: unknown): value is WorkerGrant {
  const grant = value as WorkerGrant;
  return grant?.version === 1 && typeof grant.id === "string" && typeof grant.project === "string"
    && typeof grant.generation === "string" && Number.isFinite(Date.parse(grant.at))
    && ["local", "cloud", "helper"].includes(grant.kind) && typeof grant.readOnly === "boolean"
    && ["start", "retry", "recovery", "adoption"].includes(grant.origin)
    && ["project", "machine", "default"].includes(grant.source)
    && [grant.limit, grant.before, grant.after, grant.stages, grant.helpers, grant.readOnlyStages, grant.retained]
      .every(n => Number.isSafeInteger(n) && n >= 0)
    && grant.delta === 1 && grant.after === grant.before + 1 && grant.stages + grant.helpers === grant.after;
}
