import { isLegatusProject } from "@/lib/projects/serviceProject";
import path from "node:path";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { hasTaskMigration, mutateTasksFile, TASKS_FILE } from "@/lib/tasks/store";
import { sharedLinkState } from "./runtimeState";
import { linkedContext } from "./linked";

const completed = sharedLinkState("taskRepair.completed", () => new Set<string>());
const marker = "linkedArrivalsBoardV2";

/** Runs on the next task exchange, inside the task-store transaction. The
 * marker commits with the rows, so retries and other bundles cannot reapply it. */
export function repairLinkedTasks(filePath = TASKS_FILE): void {
  if (completed.has(filePath)) return;
  const context = linkedContext();
  if (!context.self || !context.all.size) return;
  const self = context.self;
  assertStateStartupMutation(path.dirname(path.resolve(filePath)), "linked task board repair");
  // Every page build asks this first, in a worker of its own. The receipt is
  // read without the task writer, which a busy board holds almost all the time:
  // asking for it only to find the repair done failed every page of every sync.
  if (hasTaskMigration(marker, filePath)) { completed.add(filePath); return; }
  mutateTasksFile((state) => {
    if (state.migrations?.[marker]) return { state: undefined, result: undefined };
    const tasks = state.tasks.map((task) => {
      if (isLegatusProject(task.project) || !task.sync || !task.machine || task.machine === self.id || task.status !== "done") return task;
      if (task.board === undefined) return { ...task, board: "hidden" as const, boardAutoHidden: true as const };
      // Older releases stored automatic done-arrival hides as plain "hidden".
      // Explicit choices written after the arrival-default release carry this marker.
      if (task.board === "hidden" && task.boardAutoHidden === undefined && task.boardChoice !== true) return { ...task, boardAutoHidden: true as const };
      return task;
    });
    return { state: { ...state, tasks, migrations: { ...state.migrations, [marker]: new Date().toISOString() } }, result: undefined };
  }, filePath);
  completed.add(filePath);
}
