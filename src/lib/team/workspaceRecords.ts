import { publicProvisioningPipeline } from "@/lib/pipelines/provisioningRecord";
import { loadPipelinesForList } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { admissionKeys } from "@/lib/tasks/groupHide";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { conversationReader } from "./conversationProjects";
import { memberAccounts, type MemberAccounts } from "./memberAccounts";
import type { workspaceScope } from "./workspaceAccess";
import { requestWorkspaceScope } from "./workspaceRoute";

/*
 * The one place that decides what of a task, a lane or a join of the two a
 * request may read. A task and a lane each hold ids of the other, and the two
 * can belong to different projects, so filtering the rows a route answers does
 * not filter what it joined them from. A route that reads the installation's
 * tasks or lanes for a caller passes them through here before joining, and
 * passes the record it answers through `task` or `lane`. A board row goes
 * through `file`, and a flow, a runtime row or an event through `answer`: each
 * of them judges the conversations the record names by one reader
 * (`conversationReader`).
 *
 * The owner, a solo install and an unrestricted agent get every record as it
 * was read.
 */

/** Whether these are a member's records. Everyone else reads every record as stored. */
export const restricted = (records: WorkspaceRecords): boolean => records !== unrestricted;

type Scope = ReturnType<typeof workspaceScope>;

export interface WorkspaceRecords {
  /** Whether the caller reads this project. */
  reads(project: string | null | undefined): boolean;
  tasks(rows: readonly BoardTask[]): readonly BoardTask[];
  lanes(rows: readonly Pipeline[]): readonly Pipeline[];
  /** Of these lane ids, the ones the caller reads. */
  laneIds(ids: readonly string[]): string[];
  /** A task as the caller reads it. */
  task<T extends BoardTask>(task: T): T;
  /** A lane as the caller reads it, the server's own evidence left out. */
  lane(lane: Pipeline): Pipeline;
  /** A board row as the caller reads it. `placed` answers for a conversation
      that the board lists and persisted ownership does not place. */
  file(row: FileEntry, placed?: (identity: string) => string | null): FileEntry;
  accounts(project: string | null | undefined): MemberAccounts;
  /** What an answer about a project says beside its records. `own` names the
      conversation the answer is about, `engine` its engine. */
  answer<T>(project: string | null | undefined, value: T, about?: { own?: readonly (string | null | undefined)[]; engine?: string | null }): T;
}

export interface WorkspaceRecordSources {
  tasks: () => readonly BoardTask[];
  lanes: () => readonly Pipeline[];
}

export const storedRecords: WorkspaceRecordSources = { tasks: () => loadTasksForList(), lanes: () => loadPipelinesForList() };

/** The project of each conversation a board lists, by its path and its id. */
export function listedConversations(files: readonly Pick<FileEntry, "path" | "conversationId" | "project">[]): (identity: string) => string | null {
  const projects = new Map(files.flatMap(row => [[row.path, row.project], ...(row.conversationId ? [[row.conversationId, row.project]] : [])] as [string, string][]));
  return identity => projects.get(identity) ?? null;
}

const EVERY_ACCOUNT: MemberAccounts = { shows: () => true, sentence: text => text, project: value => value };

const unrestricted: WorkspaceRecords = {
  reads: () => true,
  tasks: rows => rows,
  lanes: rows => rows,
  laneIds: ids => [...ids],
  task: task => task,
  lane: publicProvisioningPipeline,
  file: row => row,
  accounts: () => EVERY_ACCOUNT,
  answer: (_project, value) => value,
};

export function workspaceRecordsFor(scope: Scope | null, sources: WorkspaceRecordSources = storedRecords): WorkspaceRecords {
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
  /* An id is named only when its record was read and is in reach: a list may
     leave records out, so an id it does not hold says nothing of its project. */
  let taskIds: ReadonlySet<string> | null = null;
  const readableTask = (id: string): boolean => (taskIds ??= new Set(sources.tasks().filter(task => reads(task.project)).map(task => task.id))).has(id);
  let lanes: ReadonlySet<string> | null = null;
  const readableLane = (id: string): boolean => (lanes ??= new Set(sources.lanes().filter(lane => reads(lane.project)).map(lane => lane.id))).has(id);
  const conversations = conversationReader(reads);
  /* A step, a hold or an origin can name a lane or a task of another project;
     a name that is neither here nor there stays. */
  let records: ReadonlySet<string> | null = null;
  const foreignRecord = (id: unknown): boolean => typeof id === "string"
    && (records ??= new Set([...sources.tasks(), ...sources.lanes()].map(row => row.id))).has(id) && !readableTask(id) && !readableLane(id);
  const answer: WorkspaceRecords["answer"] = (project, value, { own, engine } = {}) => conversations.project(accounts(project).project(value, engine ?? null), own);
  return {
    reads, accounts,
    tasks: rows => rows.filter(task => reads(task.project)),
    lanes: rows => rows.filter(lane => reads(lane.project)),
    laneIds: ids => ids.filter(readableLane),
    task(task) {
      const assignments = task.assignments.filter(conversations.assignment);
      // The admission lists keep every identifier of an assignment, its launch keys too.
      const left = new Set(task.assignments.filter(row => !assignments.includes(row)).flatMap(admissionKeys));
      const admitted = (keys: string[]) => keys.filter(key => !left.has(key));
      const seen = conversations.project({ ...task, assignments: accounts(task.project).project(assignments) });
      if (seen.doneAdmissions) seen.doneAdmissions = admitted(seen.doneAdmissions);
      if (seen.groupHidden?.admitted) seen.groupHidden.admitted = admitted(seen.groupHidden.admitted);
      if (seen.origin && foreignRecord(seen.origin.key)) (seen.origin as { key: string | null }).key = null;
      if (seen.summary?.author.kind === "stage" && foreignRecord(seen.summary.author.pipelineId)) (seen.summary.author as { pipelineId: string | null }).pipelineId = null;
      for (const held of [seen, ...seen.steps ?? []]) {
        if ("ref" in held && foreignRecord(held.ref)) delete held.ref;
        if (held.hold && foreignRecord(held.hold.ref)) delete held.hold.ref;
      }
      return seen;
    },
    lane(lane) {
      const view = accounts(lane.project);
      const seen = answer(lane.project, publicProvisioningPipeline(lane));
      const engines = new Set(lane.stages.map(stage => stage.effectiveRole?.engine));
      const engine = lane.stages.find(stage => stage.id === lane.cursor?.stageId)?.effectiveRole?.engine
        ?? (engines.size === 1 ? [...engines][0] : null);
      return {
        ...seen,
        // The lane's own line speaks of the stage it stands on.
        stateDetail: typeof lane.stateDetail === "string" ? view.sentence(conversations.project({ stateDetail: lane.stateDetail }).stateDetail, engine ?? null) : lane.stateDetail,
        taskIds: (lane.taskIds ?? []).filter(id => readableTask(id)),
        ...(lane.finishesTaskIds ? { finishesTaskIds: lane.finishesTaskIds.filter(id => readableTask(id)) } : {}),
        ...(lane.taskFinishes ? { taskFinishes: lane.taskFinishes.filter(row => readableTask(row.taskId)) } : {}),
        ...(lane.taskFinishWaits ? { taskFinishWaits: lane.taskFinishWaits.filter(row => readableTask(row.taskId))
          .map(row => ({ ...row, open: row.open.filter(readableLane) })) } : {}),
      };
    },
    file(row, placed) {
      const { spawn, launch, rateLimit, switchHold, migration, predecessorLabel } = row;
      const view = accounts(row.project);
      const shown = spawn || launch || rateLimit || switchHold || migration
        ? { ...row, ...view.project({ spawn, launch, rateLimit, switchHold, migration }, row.engine) } : { ...row };
      // This label is an account id.
      if (predecessorLabel && !view.shows(row.engine, predecessorLabel)) delete shown.predecessorLabel;
      return conversations.project(shown, [row.path, row.conversationId], placed);
    },
    answer,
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
