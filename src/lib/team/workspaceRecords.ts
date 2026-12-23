import { publicProvisioningPipeline } from "@/lib/pipelines/provisioningRecord";
import { loadPipelinesForList } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";

import { memberAccounts, type MemberAccounts } from "./memberAccounts";
import type { workspaceScope } from "./workspaceAccess";
import { requestWorkspaceScope } from "./workspaceRoute";

/*
 * The one place that decides what of a task, a lane or a join of the two a
 * request may read. A task and a lane each hold ids of the other, and the two
 * can belong to different projects, so filtering the rows a route answers does
 * not filter what it joined them from. A route that reads the installation's
 * tasks or lanes for a caller passes them through here before joining, and
 * passes the record it answers through `task` or `lane`.
 *
 * The owner, a solo install and an unrestricted agent get every record as it
 * was read.
 */

type Scope = ReturnType<typeof workspaceScope>;

export interface WorkspaceRecords {
  /** Whether the caller reads this project. */
  reads(project: string | null | undefined): boolean;
  tasks(rows: readonly BoardTask[]): readonly BoardTask[];
  lanes(rows: readonly Pipeline[]): readonly Pipeline[];
  /** A task as the caller reads it. */
  task<T extends BoardTask>(task: T): T;
  /** A lane as the caller reads it, the server's own evidence left out. */
  lane(lane: Pipeline): Pipeline;
  accounts(project: string | null | undefined): MemberAccounts;
  /** What an answer about a project says beside its records. */
  answer<T>(project: string | null | undefined, value: T): T;
}

export interface WorkspaceRecordSources {
  tasks: () => readonly BoardTask[];
  lanes: () => readonly Pipeline[];
}

const stored: WorkspaceRecordSources = { tasks: () => loadTasksForList(), lanes: () => loadPipelinesForList() };

const EVERY_ACCOUNT: MemberAccounts = { shows: () => true, sentence: text => text, project: value => value };

const unrestricted: WorkspaceRecords = {
  reads: () => true,
  tasks: rows => rows,
  lanes: rows => rows,
  task: task => task,
  lane: publicProvisioningPipeline,
  accounts: () => EVERY_ACCOUNT,
  answer: (_project, value) => value,
};

export function workspaceRecordsFor(scope: Scope | null, sources: WorkspaceRecordSources = stored): WorkspaceRecords {
  if (!scope || scope.owner) return unrestricted;
  const access = new Map<string | null, boolean>();
  const reads = (project: string | null | undefined): boolean => {
    const key = project ?? null;
    if (!access.has(key)) access.set(key, scope.access(key) !== "none");
    return access.get(key)!;
  };
  const views = new Map<string | null, MemberAccounts>();
  const accounts = (project: string | null | undefined): MemberAccounts => {
    const key = project ?? null;
    if (!views.has(key)) views.set(key, memberAccounts(key));
    return views.get(key)!;
  };
  let foreignTasks: ReadonlySet<string> | null = null;
  const foreignTask = (id: string): boolean => (foreignTasks ??= new Set(sources.tasks().filter(task => !reads(task.project)).map(task => task.id))).has(id);
  /* The lanes out of reach: their ids, and per task the conversations they
     put on it as assignments. */
  let foreignLanes: { ids: ReadonlySet<string>; conversations: ReadonlyMap<string, ReadonlySet<string>> } | null = null;
  const foreign = () => {
    if (foreignLanes) return foreignLanes;
    const ids = new Set<string>();
    const conversations = new Map<string, Set<string>>();
    for (const lane of sources.lanes()) {
      if (reads(lane.project)) continue;
      ids.add(lane.id);
      const held = lane.runs.flatMap(run => run.attempts.flatMap(attempt => [attempt.conversationId, attempt.agentPath, attempt.launchId]));
      for (const task of lane.taskIds ?? []) {
        const known = conversations.get(task) ?? new Set<string>();
        for (const id of held) if (id) known.add(id);
        conversations.set(task, known);
      }
    }
    return foreignLanes = { ids, conversations };
  };
  return {
    reads, accounts,
    tasks: rows => rows.filter(task => reads(task.project)),
    lanes: rows => rows.filter(lane => reads(lane.project)),
    task(task) {
      const held = task.assignments.length ? foreign().conversations.get(task.id) : undefined;
      const assignments = held ? task.assignments.filter(row => ![row.conversationId, row.path, row.launchId].some(id => id && held.has(id))) : task.assignments;
      return { ...task, assignments: accounts(task.project).project(assignments) };
    },
    lane(lane) {
      const view = accounts(lane.project);
      const seen = view.project(publicProvisioningPipeline(lane));
      const engines = new Set(lane.stages.map(stage => stage.effectiveRole?.engine));
      const engine = lane.stages.find(stage => stage.id === lane.cursor?.stageId)?.effectiveRole?.engine
        ?? (engines.size === 1 ? [...engines][0] : null);
      return {
        ...seen,
        // The lane's own line speaks of the stage it stands on.
        stateDetail: typeof lane.stateDetail === "string" ? view.sentence(lane.stateDetail, engine ?? null) : lane.stateDetail,
        taskIds: (lane.taskIds ?? []).filter(id => !foreignTask(id)),
        ...(lane.finishesTaskIds ? { finishesTaskIds: lane.finishesTaskIds.filter(id => !foreignTask(id)) } : {}),
        ...(lane.taskFinishes ? { taskFinishes: lane.taskFinishes.filter(row => !foreignTask(row.taskId)) } : {}),
        ...(lane.taskFinishWaits ? { taskFinishWaits: lane.taskFinishWaits.filter(row => !foreignTask(row.taskId))
          .map(row => ({ ...row, open: row.open.filter(id => !foreign().ids.has(id)) })) } : {}),
      };
    },
    answer: (project, value) => accounts(project).project(value),
  };
}

/** The reader for one request. Authority is read here and kept for the answer;
    the route's own gate decides again before the answer leaves. */
export function workspaceRecords(request: Request): WorkspaceRecords {
  return workspaceRecordsFor(requestWorkspaceScope(request));
}

/** The accounts a member may read in a project, or null for a caller who reads them all. */
export function requestAccounts(request: Request, project: string | null | undefined): MemberAccounts | null {
  const scope = requestWorkspaceScope(request);
  return !scope || scope.owner ? null : workspaceRecordsFor(scope).accounts(project);
}
