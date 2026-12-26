import { workerSnapshot } from "@/lib/state/workerSlots";
import { WORKER_LIMIT_DEFAULT, WORKER_LIMIT_MIN, WORKER_LIMIT_MAX, type WorkerLimitSource } from "./workerLimit";

/** `runningMachine` counts every project of the installation; a workspace member's answer leaves it out. */
export interface WorkerReading { running: number; runningMachine?: number; limit: number; source: WorkerLimitSource; machine: number }
export function workerReading(project: string): Required<WorkerReading> {
  const counts = workerSnapshot();
  const limit = counts.effective(project);
  return { running: counts.running(project), runningMachine: counts.machine, limit: limit.value, source: limit.source, machine: limit.machine };
}
export function workerLimitAnswer(project: string | null) {
  const counts = workerSnapshot();
  const stored = counts.settings;
  const machine = stored.machine?.value ?? WORKER_LIMIT_DEFAULT;
  const key = project ? counts.resolve(project) : null;
  const own = key ? counts.override(key) : null;
  return {
    machine: { value: machine, default: WORKER_LIMIT_DEFAULT, min: WORKER_LIMIT_MIN, max: WORKER_LIMIT_MAX, source: stored.machine ? "machine" : "default", changedAt: stored.machine?.changedAt ?? null, changedBy: stored.machine?.changedBy ?? null },
    project: key ? { key, value: own?.value ?? null, effective: own?.value ?? machine, source: own ? "project" : stored.machine ? "machine" : "default" } : null,
    running: { here: key ? counts.byProject.get(key) ?? 0 : null, machine: counts.machine },
  };
}
export type WorkerLimitAnswer = ReturnType<typeof workerLimitAnswer>;
