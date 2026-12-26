import type { BoardTask } from "@/lib/tasks/types";

export const SYSTEM_RUN_ORIGIN = "internal-autonomous-runs";

export function isSystemRunTask(task: Pick<BoardTask, "origin">): boolean {
  return task.origin?.kind === "launch" && task.origin.key === SYSTEM_RUN_ORIGIN;
}

const LEGATUS_PREFIX = "legatus:";

export function isLegatusProject(project: string): boolean {
  return project.startsWith(LEGATUS_PREFIX);
}

export function legatusProjectKey(installId: string): string {
  return LEGATUS_PREFIX + installId;
}

const ordinaryTaskSnapshots = new WeakMap<readonly BoardTask[], readonly BoardTask[]>();

export function ordinaryBoardTasks(tasks: readonly BoardTask[]): readonly BoardTask[] {
  const cached = ordinaryTaskSnapshots.get(tasks);
  if (cached) return cached;
  const ordinary = tasks.some(task => isLegatusProject(task.project)) ? Object.freeze(tasks.filter(task => !isLegatusProject(task.project))) : tasks;
  if (Object.isFrozen(tasks)) ordinaryTaskSnapshots.set(tasks, ordinary);
  return ordinary;
}
