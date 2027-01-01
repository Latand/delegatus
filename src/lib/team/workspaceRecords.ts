import { publicProvisioningPipeline } from "@/lib/pipelines/provisioningRecord";
import { loadFlow } from "@/lib/flows/store";
import { findPipelineRecord, loadPipelinesForList } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { agentRegistry } from "@/lib/agent/registry";
import { senderProjectNames } from "@/lib/runtime/agentMessageAuthor";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { projectNamer, type ProjectNamer } from "@/lib/projects/projectName";
import { admissionKeys } from "@/lib/tasks/groupHide";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask, TaskHold } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { conversationProjectOf, conversationReader, inOnePlacementView, recordIdShaped, type RecordAbout, type RecordKind } from "./conversationProjects";
import { memberAccounts, type MemberAccounts } from "./memberAccounts";
import type { workspaceScope } from "./workspaceAccess";
import { requestWorkspaceScope } from "./workspaceRoute";
import { knownWorkspaceProjects } from "./workspaces";

/*
 * The one place that decides what of a task, a lane or a join of the two a
 * request may read. A task and a lane each hold ids of the other, and the two
 * can belong to different projects, so filtering the rows a route answers does
 * not filter what it joined them from. A route that reads the installation's
 * tasks or lanes for a caller passes them through here before joining, and
 * passes the record it answers through `task` or `lane`. A board row goes
 * through `file`, and a flow, a runtime row, an event or the whole answer of a
 * route in `MEMBER_ANSWER_ROUTES` through `answer`: each of them judges the
 * conversations, lanes, tasks and projects the record names by one reader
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
  /** The same for task ids: a stored lane and one still waiting to be created name the same tasks. */
  taskIds(ids: readonly string[]): string[];
  /** A task as the caller reads it. */
  task<T extends BoardTask>(task: T): T;
  /** A list of them, their conversations placed over one view of the registry. */
  taskRows<T extends BoardTask>(tasks: readonly T[]): T[];
  /** A lane as the caller reads it, the server's own evidence left out. */
  lane(lane: Pipeline): Pipeline;
  /** A board row as the caller reads it. `placed` answers for a conversation
      that the board lists and persisted ownership does not place. */
  file(row: FileEntry, placed?: (identity: string) => string | null): FileEntry;
  accounts(project: string | null | undefined): MemberAccounts;
  /** What an answer about a project says beside its records. `own` names the
      conversation the answer is about, `id` its lane or task, `engine` its engine. */
  answer<T>(project: string | null | undefined, value: T, about?: Omit<RecordAbout, "placed"> & { engine?: string | null }): T;
}

export interface WorkspaceRecordSources {
  tasks: () => readonly BoardTask[];
  lanes: () => readonly Pipeline[];
}

export const storedRecords: WorkspaceRecordSources = { tasks: () => loadTasksForList(), lanes: () => loadPipelinesForList() };

/** The project of each conversation a board lists, by its path and its id. */
export function listedConversations(files: readonly Pick<FileEntry, "path" | "conversationId" | "project">[]): (identity: string) => string | null {
  const projects = new Map<string, string>();
  for (const row of files) {
    projects.set(row.path, row.project);
    if (row.conversationId) projects.set(row.conversationId, row.project);
  }
  return identity => projects.get(identity) ?? null;
}

const EVERY_ACCOUNT: MemberAccounts = { shows: () => true, sentence: text => text, project: value => value };

const unrestricted: WorkspaceRecords = {
  reads: () => true,
  tasks: rows => rows,
  lanes: rows => rows,
  laneIds: ids => [...ids],
  taskIds: ids => [...ids],
  task: task => task,
  taskRows: tasks => [...tasks],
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
  /* An id is named only when its record was read and is in reach. The lists
     leave out archived lanes, which the store answers for one by one; an id
     that no store holds says nothing of its project and is out of reach. */
  const byId = (rows: readonly { id: string; project: string }[]) => new Map(rows.map(row => [row.id, row.project]));
  let taskProjects: ReadonlyMap<string, string> | null = null, laneProjects: ReadonlyMap<string, string> | null = null;
  const tasks = () => taskProjects ??= byId(sources.tasks());
  const lanes = () => laneProjects ??= byId(sources.lanes());
  const unlisted = new Map<string, string | null>();
  const stored = (kind: "lane" | "flow", id: string): string | null => {
    const key = `${kind}:${id}`;
    if (!unlisted.has(key)) unlisted.set(key, (kind === "lane" ? findPipelineRecord(id) : loadFlow(id))?.project ?? null);
    return unlisted.get(key)!;
  };
  const projectOfRecord = (kind: RecordKind, id: string): string | null => kind === "task" ? tasks().get(id) ?? null
    : (kind === "lane" ? lanes().get(id) : null) ?? stored(kind, id);
  const readable = (kind: RecordKind, id: string): boolean => { const project = projectOfRecord(kind, id); return project !== null && reads(project); };
  const readableTask = (id: string): boolean => readable("task", id), readableLane = (id: string): boolean => readable("lane", id);
  let seats: ReadonlyMap<string, string> | null = null, projects: ReadonlySet<string> | null = null, names: ReadonlySet<string> | null = null;
  let namer: ProjectNamer | null = null;
  // One snapshot names every project this answer asks about.
  const senderNames = (project: string, cwd?: string | null) => senderProjectNames(project, cwd, namer ??= projectNamer({ scan: false }));
  const conversations = conversationReader(reads, {
    of: projectOfRecord,
    listed: id => tasks().get(id) ?? lanes().get(id) ?? null,
    // The registry can lose a conversation whose seat still names it and its project.
    seated: identity => (seats ??= new Map(activeOrchestratorSeats().flatMap(seat => [seat.conversationId, seat.path]
      .flatMap(named => named ? [[named, seat.project] as const] : [])))).get(identity) ?? null,
    known: project => (projects ??= new Set([...tasks().values(), ...lanes().values(), ...knownWorkspaceProjects()])).has(project),
    named: (name, own) => (names ??= new Set(scope.projectFilter.allowed.flatMap(project => senderNames(project)))).has(name)
      || own.some(identity => {
        const project = conversationProjectOf(identity);
        const profile = identity.startsWith("conversation_") ? agentRegistry().conversation(identity as `conversation_${string}`)?.generations.at(-1)?.launchProfile : null;
        return project !== null && reads(project) && senderNames(project, profile?.cwd).includes(name);
      }),
  });
  /** A step's or a hold's ref is free text. One that may be a record's id stays
      when that record is read and in reach; a form's id and a step's are the task's own. */
  const refOut = (ref: string, task: BoardTask): boolean => recordIdShaped(ref) && !/^pr_[a-f0-9]{32}$/.test(ref)
    && ref !== task.id && !task.steps?.some(step => step.id === ref) && !readableTask(ref) && !readableLane(ref) && !conversations.reaches(ref);
  const answer: WorkspaceRecords["answer"] = (project, value, { engine, ...about } = {}) => conversations.project(accounts(project).project(value, engine ?? null), about);
  return {
    reads, accounts,
    tasks: rows => rows.filter(task => reads(task.project)),
    lanes: rows => rows.filter(lane => reads(lane.project)),
    laneIds: ids => ids.filter(readableLane),
    taskIds: ids => ids.filter(readableTask),
    task(task) {
      const assignments = task.assignments.every(conversations.assignment) ? task.assignments : task.assignments.filter(conversations.assignment);
      const shown = accounts(task.project).project(assignments);
      let seen = conversations.project(shown === task.assignments ? task : { ...task, assignments: shown }, { id: task.id });
      if (assignments.length < task.assignments.length) {
        // The admission lists keep every identifier of an assignment, its launch keys too.
        const left = new Set(task.assignments.filter(row => !assignments.includes(row)).flatMap(admissionKeys));
        const admitted = (keys: string[]) => keys.filter(key => !left.has(key));
        seen = { ...seen };
        if (seen.doneAdmissions) seen.doneAdmissions = admitted(seen.doneAdmissions);
        if (seen.groupHidden?.admitted) seen.groupHidden = { ...seen.groupHidden, admitted: admitted(seen.groupHidden.admitted) };
      }
      const referred = <H extends { ref?: string; hold?: TaskHold }>(held: H): H => {
        const out = (part: { ref?: string } | undefined) => Boolean(part) && "ref" in part! && (!part!.ref || refOut(part!.ref, task));
        const own = out(held), hold = out(held.hold);
        if (!own && !hold) return held;
        const copy = { ...held, ...(hold ? { hold: { ...held.hold! } } : {}) };
        if (own) delete copy.ref;
        if (hold) delete copy.hold!.ref;
        return copy;
      };
      const steps = seen.steps?.map(referred);
      if (steps?.some((step, at) => step !== seen.steps![at])) seen = { ...seen, steps };
      return referred(seen);
    },
    lane(lane) {
      const view = accounts(lane.project);
      const seen = answer(lane.project, publicProvisioningPipeline(lane), { id: lane.id });
      const engines = new Set(lane.stages.map(stage => stage.effectiveRole?.engine));
      const engine = lane.stages.find(stage => stage.id === lane.cursor?.stageId)?.effectiveRole?.engine
        ?? (engines.size === 1 ? [...engines][0] : null);
      return {
        ...seen,
        // The lane's own line speaks of the stage it stands on.
        stateDetail: typeof lane.stateDetail === "string" ? view.sentence(conversations.project({ stateDetail: lane.stateDetail }, { id: lane.id }).stateDetail, engine ?? null) : lane.stateDetail,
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
      let shown = spawn || launch || rateLimit || switchHold || migration
        ? { ...row, ...view.project({ spawn, launch, rateLimit, switchHold, migration }, row.engine) } : row;
      // This label is an account id.
      if (predecessorLabel && !view.shows(row.engine, predecessorLabel)) { shown = { ...shown }; delete shown.predecessorLabel; }
      return conversations.project(shown, { own: [row.path, row.conversationId], placed });
    },
    taskRows(tasks) { return inOnePlacementView(() => tasks.map(task => this.task(task))); },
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
