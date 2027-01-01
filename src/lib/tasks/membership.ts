import crypto from "node:crypto";

import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";
import { canonicalProject } from "@/lib/projects/aliases";

import { isoNow } from "./helpers";
import { withTaskCompletion } from "./completion";
import { internalConversationKind } from "./internalConversations";
import { mutatePreparedPipelineTasks, mutateTasks, mutateTasksAsync } from "./store";
import { taskHasOwner, UNTITLED_TASK_TEXT, type BoardTask, type TaskAssignment, type TaskOrigin, type TaskStatus } from "./types";

/**
 * Canonical task membership (#1586, design slice A).
 *
 * Every conversation the board admits belongs to at least one task. This module
 * is the single writer of that fact: a launch, an import or a container without
 * a recorded task obtains a placeholder task and a `linked` assignment in one
 * task-file transaction, keyed by a durable admission origin so a replay after a
 * crash or a lost response converges on the same task. Membership is
 * descriptive: it grants no runtime authority and never starts an agent.
 */

export { UNTITLED_TASK_TEXT } from "./types";
/** Newly refined titles stay short; longer imported text is kept as is. */
export const PLACEHOLDER_TITLE_LIMIT = 80;

export interface MembershipIdentity {
  conversationId?: string | null;
  launchId?: string | null;
  clientAttemptId?: string | null;
  path?: string | null;
  engine?: "claude" | "codex" | null;
  accountId?: string | null;
}

export interface MembershipInput {
  /** Project of a placeholder to create; explicit targets carry their own. */
  project: string;
  /** Durable admission origin: the conversation, launch or container identity. */
  origin: Pick<TaskOrigin, "kind" | "key">;
  /** Human title for a placeholder created by this admission (first prompt, pipeline task, …). */
  title?: string | null;
  /** Concise human brief supplied by the launcher, separate from its scaffold. */
  description?: string | null;
  identity: MembershipIdentity;
  /** Explicit targets from a task-local launch: all must exist, none is created. */
  explicitTaskIds?: readonly string[];
  /** Pipeline targets removed since binding resolve to this container origin
      inside the same snapshot transaction. Explicit operator targets omit it. */
  fallbackOrigin?: Pick<TaskOrigin, "kind" | "key">;
  /** Participants whose recorded membership this launch joins (a reviewer joins
      the work it reviews). When none holds a task, the fallback placeholder
      binds them beside the launch itself. */
  inherit?: readonly MembershipIdentity[];
  /** Admission already carries a usable name (a fresh launch or a completed
      conversation), so the first card displays it without waiting for refine. */
  titled?: boolean;
  /** Set by launch admission; the reconcile pass and delete replacements
      record conversations that already run and pass none. */
  admit?: MembershipAdmission;
  /** Launch authority also follows related identities when an explicit target
      suppresses assignment inheritance. Failed assignments retain that history. */
  admitRelated?: { identities: readonly MembershipIdentity[]; taskIds?: readonly string[]; admit: MembershipAdmission };
}

export type MembershipResult =
  | { ok: true; tasks: BoardTask[]; taskIds: string[]; created: string[]; changed: boolean }
  | { ok: false; error: string; status: number; code?: string };

/** Launch admission's check of every task a launch resolved to, before any
    process opens (docs/design/linked-installs.md M.4 seam 2). */
export type MembershipAdmission = (tasks: readonly BoardTask[]) => { error: string; status: number; code: string } | null;

function normalizeTitle(title: string | null | undefined): string {
  const first = (title ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!first) return UNTITLED_TASK_TEXT;
  return first.length > PLACEHOLDER_TITLE_LIMIT ? `${first.slice(0, PLACEHOLDER_TITLE_LIMIT - 1).trimEnd()}…` : first;
}

/** Whether an assignment records this identity. The canonical conversation id
    decides first: a resume successor carries a new launch id for the same
    conversation and must find the membership that conversation already holds.
    Launch and attempt keys decide for rows that predate the conversation id;
    the transcript path is the last resort for legacy rows. */
export function assignmentHoldsIdentity(assignment: TaskAssignment, identity: MembershipIdentity): boolean {
  if (identity.conversationId && assignment.conversationId) return assignment.conversationId === identity.conversationId;
  if (identity.launchId && assignment.launchId) return assignment.launchId === identity.launchId;
  if (identity.clientAttemptId && assignment.clientAttemptId) return assignment.clientAttemptId === identity.clientAttemptId;
  return Boolean(identity.path) && assignment.path === identity.path;
}

const sameIdentity = assignmentHoldsIdentity;

/** The identity an existing assignment row stands for, or null for a row that
    names no launch, conversation or transcript (a pane-only spawn marker). */
export function assignmentIdentity(assignment: TaskAssignment): MembershipIdentity | null {
  const identity: MembershipIdentity = {
    launchId: assignment.launchId ?? null,
    clientAttemptId: assignment.clientAttemptId ?? null,
    conversationId: assignment.conversationId ?? null,
    path: assignment.path ?? null,
    engine: assignment.engine ?? null,
    accountId: assignment.accountId ?? null,
  };
  return hasIdentity(identity) ? identity : null;
}

/** The admission origin a replacement placeholder for this row carries: the
    launch's durable key when the row came from a Viewer launch, so a replay of
    that launch converges on the replacement; otherwise the conversation. */
export function assignmentAdmissionOrigin(assignment: TaskAssignment): Pick<TaskOrigin, "kind" | "key"> | null {
  const launchKey = assignment.clientAttemptId ?? assignment.launchId;
  if (launchKey) return { kind: "launch", key: launchKey };
  const conversationKey = assignment.conversationId ?? assignment.path;
  return conversationKey ? { kind: "conversation", key: conversationKey } : null;
}

/** Whether any task still records a live (non-failed) assignment for the identity. */
export function identityHeldBy(tasks: readonly BoardTask[], identity: MembershipIdentity): boolean {
  return tasks.some((task) => task.assignments.some((assignment) => assignment.state !== "failed" && sameIdentity(assignment, identity)));
}

/** The one status rule of a start, a linked launch or a cloud submission:
    Inbox work becomes Assigned and every other column is left as it is. */
function statusOnStart(status: TaskStatus): TaskStatus {
  return status === "inbox" ? "assigned" : status;
}

/** Upserts one assignment that carries the identity. An existing assignment
    (any state) keeps its state and gains the identifiers it lacked; a new one
    is `linked`, which claims membership only, never a delivery. */
function upsertLinked(task: BoardTask, identity: MembershipIdentity, now: string): { task: BoardTask; changed: boolean } {
  const index = task.assignments.findIndex((assignment) => sameIdentity(assignment, identity));
  if (index >= 0) {
    const current = task.assignments[index]!;
    const merged: TaskAssignment = {
      ...current,
      ...(identity.launchId && !current.launchId ? { launchId: identity.launchId } : {}),
      ...(identity.clientAttemptId && !current.clientAttemptId ? { clientAttemptId: identity.clientAttemptId } : {}),
      ...(identity.conversationId && !current.conversationId ? { conversationId: identity.conversationId } : {}),
      path: current.path ?? identity.path ?? null,
      ...(identity.engine && !current.engine ? { engine: identity.engine } : {}),
      ...(identity.accountId && !current.accountId ? { accountId: identity.accountId } : {}),
    };
    const changed = JSON.stringify(merged) !== JSON.stringify(current);
    if (!changed) return { task, changed: false };
    const assignments = task.assignments.slice();
    assignments[index] = merged;
    return { task: { ...task, assignments, updatedAt: now }, changed: true };
  }
  const assignment: TaskAssignment = {
    ...(identity.launchId ? { launchId: identity.launchId, statusBeforeLink: task.status } : {}),
    ...(identity.clientAttemptId ? { clientAttemptId: identity.clientAttemptId } : {}),
    path: identity.path ?? null,
    ...(identity.conversationId ? { conversationId: identity.conversationId } : {}),
    panePid: null,
    state: "linked",
    error: null,
    at: now,
    ...(identity.engine ? { engine: identity.engine } : {}),
    ...(identity.accountId ? { accountId: identity.accountId } : {}),
  };
  return { task: { ...task, status: statusOnStart(task.status), assignments: [...task.assignments, assignment], updatedAt: now }, changed: true };
}

/** The durable admission key of a launch: its launch id or client attempt id. */
function sameKey(assignment: TaskAssignment, identity: MembershipIdentity): boolean {
  if (identity.launchId && assignment.launchId) return assignment.launchId === identity.launchId;
  return Boolean(identity.clientAttemptId) && assignment.clientAttemptId === identity.clientAttemptId;
}

function hasIdentity(identity: MembershipIdentity): boolean {
  return Boolean(identity.launchId || identity.clientAttemptId || identity.conversationId || identity.path);
}

/**
 * Resolve or create the task(s) a conversation/launch belongs to and record the
 * assignment, purely over a task snapshot. Resolution order: explicit targets;
 * the task whose origin key matches; a task already holding a canonical
 * assignment for the identity (the conversation id first, so a resume
 * successor keeps its conversation's task); a task held by a participant the
 * launch inherits from; otherwise one new placeholder. The placeholder
 * is exempt from the user-facing per-project task limit: membership is
 * mandatory, and refusing it would leave an agent outside every task.
 */
export function ensureTaskMembership(existing: readonly BoardTask[], input: MembershipInput, deps: { now?: () => string; id?: () => string } = {}): MembershipResult {
  const project = input.project.trim();
  if (!project && !input.explicitTaskIds?.length) return { ok: false, error: "project is required", status: 400 };
  if (!input.origin.key.trim()) return { ok: false, error: "membership origin key is required", status: 400 };
  if (!hasIdentity(input.identity)) return { ok: false, error: "membership needs a launch, conversation or path identity", status: 400 };
  const relatedAdmission = input.admitRelated;
  if (relatedAdmission) {
    const retained = new Set(relatedAdmission.taskIds);
    const related = existing.filter(task => retained.has(task.id) || task.assignments.some(assignment =>
      relatedAdmission.identities.some(identity => sameIdentity(assignment, identity))));
    if ([...retained].some(id => !related.some(task => task.id === id))) {
      return { ok: false, error: "retained task authority is unavailable; operator recovery required", status: 403, code: "PROACTIVE_EXECUTION_FENCED" };
    }
    const refusal = relatedAdmission.admit(related);
    if (refusal) return { ok: false, ...refusal };
  }
  const now = deps.now?.() ?? isoNow();
  let tasks = existing.slice();
  let changed = false;
  const commit = (index: number, next: { task: BoardTask; changed: boolean }) => {
    if (!next.changed) return;
    tasks[index] = withTaskCompletion(next.task, tasks[index]!);
    changed = true;
  };

  /* A retry keeps its original target set: the tasks already holding this
     attempt/launch key are the admission's recorded targets, and a placeholder
     minted for this key means the original had no explicit target at all. */
  const keyed = tasks.filter((task) => task.assignments.some((assignment) => assignment.state !== "failed" && sameKey(assignment, input.identity)));
  const placeholderForKey = tasks.find((task) => task.project === (project || task.project) && task.origin?.kind === input.origin.kind && task.origin.key === input.origin.key);
  if (input.explicitTaskIds?.length) {
    const fallbackOrigin = input.fallbackOrigin;
    const recordedFallback = fallbackOrigin && tasks.find((task) => task.project === project
      && task.origin?.kind === fallbackOrigin.kind && task.origin.key === fallbackOrigin.key
      && task.assignments.some((assignment) => sameKey(assignment, input.identity)));
    if (recordedFallback && keyed.every((task) => task.id === recordedFallback.id)) return ensureTaskMembership(existing, {
      ...input, origin: fallbackOrigin!, explicitTaskIds: undefined, fallbackOrigin: undefined,
    }, deps);
    const unique = [...new Set(input.explicitTaskIds)];
    if (placeholderForKey && !unique.includes(placeholderForKey.id)) {
      return { ok: false, error: "this launch was admitted without a task target; a retry cannot add one", status: 409 };
    }
    if (keyed.length && (keyed.length !== unique.length || keyed.some((task) => !unique.includes(task.id)))) {
      return { ok: false, error: "this launch was admitted with a different task target set; a retry keeps the original", status: 409 };
    }
    const indexes = unique.map((id) => tasks.findIndex((task) => task.id === id));
    const missing = indexes.findIndex((index) => index < 0);
    if (missing >= 0) {
      if (input.fallbackOrigin) return ensureTaskMembership(existing, {
        ...input, origin: input.fallbackOrigin, explicitTaskIds: undefined, fallbackOrigin: undefined,
      }, deps);
      return { ok: false, error: `task ${unique[missing]} is not available`, status: 404 };
    }
    const projects = new Set(indexes.map((index) => canonicalProject(tasks[index]!.project)));
    if (projects.size > 1 || (project && !projects.has(canonicalProject(project)))) return { ok: false, error: "explicit tasks must belong to the launch's project", status: 409 };
    const refused = input.admit?.(indexes.map((index) => tasks[index]!));
    if (refused) return { ok: false, ...refused };
    for (const index of indexes) commit(index, upsertLinked(tasks[index]!, input.identity, now));
    return { ok: true, tasks: changed ? tasks : existing.slice(), taskIds: unique, created: [], changed };
  }

  const byOrigin = tasks.findIndex((task) => task.project === project && task.origin?.kind === input.origin.kind && task.origin.key === input.origin.key);
  if (byOrigin >= 0) {
    const refused = input.admit?.([tasks[byOrigin]!]);
    if (refused) return { ok: false, ...refused };
    commit(byOrigin, upsertLinked(tasks[byOrigin]!, input.identity, now));
    return { ok: true, tasks: changed ? tasks : existing.slice(), taskIds: [tasks[byOrigin]!.id], created: [], changed };
  }

  /* Membership follows the conversation, whatever project the launch directory
     derives: a resume from another checkout keeps its conversation's task. */
  const held = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => task.assignments.some((assignment) => assignment.state !== "failed" && sameIdentity(assignment, input.identity)));
  if (held.length) {
    const refused = input.admit?.(held.map(({ task }) => task));
    if (refused) return { ok: false, ...refused };
    for (const { index } of held) commit(index, upsertLinked(tasks[index]!, input.identity, now));
    return { ok: true, tasks: changed ? tasks : existing.slice(), taskIds: held.map(({ task }) => task.id), created: [], changed };
  }

  /* A participant this launch joins (the implementer a reviewer reviews)
     already holds a task: the launch joins that membership. */
  const inherit = (input.inherit ?? []).filter(hasIdentity);
  const inherited = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => inherit.some((identity) => task.assignments.some((assignment) => assignment.state !== "failed" && sameIdentity(assignment, identity))));
  if (inherited.length) {
    const refused = input.admit?.(inherited.map(({ task }) => task));
    if (refused) return { ok: false, ...refused };
    for (const { index } of inherited) commit(index, upsertLinked(tasks[index]!, input.identity, now));
    return { ok: true, tasks: changed ? tasks : existing.slice(), taskIds: inherited.map(({ task }) => task.id), created: [], changed };
  }

  const id = deps.id?.() ?? crypto.randomUUID();
  const placeholder: BoardTask = {
    id,
    project,
    status: "inbox",
    text: [normalizeTitle(input.title), input.description?.trim()].filter(Boolean).join("\n"),
    placement: "unplaced",
    /* Launches name their tasks before execution. Legacy scan admissions may
       still need refinement when they have no usable title. */
    origin: { kind: input.origin.kind, key: input.origin.key, refinement: input.titled && input.title?.trim() ? "titled" : "pending" },
    assignments: [],
    createdAt: now,
    updatedAt: now,
  };
  /* Every recorded participant is bound in the same transaction, so the
     fallback names the whole exchange (implementer and reviewer), never the
     reviewer alone. */
  let bound = upsertLinked(placeholder, input.identity, now).task;
  for (const identity of inherit) bound = upsertLinked(bound, identity, now).task;
  tasks = [...tasks, bound];
  return { ok: true, tasks, taskIds: [id], created: [id], changed: true };
}

/** Pipeline admission needs every candidate the resolver can consult, including
 * failed assignments for related-task authority and legacy attempt-only rows.
 * The launch receipt consumes the resolved ids. The returned task snapshot
 * here covers only the candidates and any new placeholder. */
export function commitPreparedPipelineMembership(input: MembershipInput): MembershipResult {
  const references: [string, string][] = [[input.origin.kind, input.origin.key]];
  if (input.fallbackOrigin) references.push([input.fallbackOrigin.kind, input.fallbackOrigin.key]);
  for (const identity of [input.identity, ...input.inherit ?? [], ...input.admitRelated?.identities ?? []]) {
    if (identity.conversationId) references.push(["conversationId", identity.conversationId]);
    if (identity.launchId) references.push(["launchId", identity.launchId]);
    if (identity.clientAttemptId) references.push(["clientAttemptId", identity.clientAttemptId]);
    if (identity.path) references.push(["agentPath", identity.path]);
  }
  const ids = [...input.explicitTaskIds ?? [], ...input.admitRelated?.taskIds ?? []];
  return mutatePreparedPipelineTasks(references, ids, tasks => {
    const result = ensureTaskMembership(tasks, input);
    return { tasks: result.ok && result.changed ? result.tasks : undefined, result };
  });
}

/** {@link ensureTaskMembership} inside the serialized task-file transaction. */
export function commitTaskMembership(input: MembershipInput, filePath?: string): MembershipResult {
  return mutateTasks((tasks) => {
    const result = ensureTaskMembership(tasks, input);
    return { tasks: result.ok && result.changed ? result.tasks : undefined, result };
  }, filePath);
}

/** Fills in the identifiers a launch learned after its receipt (launch id,
    conversation id) on the assignment the admission recorded under the client
    attempt key. Idempotent; a missing task or assignment is a no-op. */
export function recordLaunchIdentity(existing: readonly BoardTask[], taskIds: readonly string[], identity: MembershipIdentity, now = isoNow()): { tasks: BoardTask[]; changed: boolean } {
  const tasks = existing.slice();
  let changed = false;
  for (const taskId of taskIds) {
    const index = tasks.findIndex((task) => task.id === taskId);
    if (index < 0) continue;
    const next = upsertLinked(tasks[index]!, identity, now);
    if (next.changed) {
      tasks[index] = next.task;
      changed = true;
    }
  }
  return { tasks, changed };
}

/** A fresh launch whose receipt failed before it wrote a transcript. */
export interface FailedLaunchIdentity {
  launchId: string;
  conversationId: string | null;
  clientAttemptId: string | null;
  error: string | null;
}

/** The one status rule of a start that proved it never ran: the task goes back
    to Inbox only when that start moved it and nothing else still holds it. */
function statusOnRefusedStart(task: Pick<BoardTask, "status" | "assignments" | "cloudStarts">, movedFromInbox: boolean): TaskStatus {
  return task.status === "assigned" && movedFromInbox && !taskHasOwner(task) ? "inbox" : task.status;
}

/**
 * A launch that fails leaves its task where it was (#2170). Admission linked
 * the launch before anything ran, and linking moved an Inbox task to Assigned;
 * nothing ever ran, so the launch's row is marked failed with the launch's own
 * error. A task that linking moved from Inbox goes back when nothing else
 * is live; a task already Assigned keeps its status. Legacy rows without a
 * recorded status retain the Inbox fallback. The failed row
 * stays on the task, so its card keeps the failed launch and its Retry.
 * A cloud stage that started the task holds it too, without a row.
 *
 * Only the row this launch created is touched: a `linked` row naming this
 * launch id and, when it names one, this launch's conversation. The task a
 * launch minted for itself (its own placeholder, keyed by the launch) had no
 * place to be before, and is left as it is.
 */
export function failUnstartedLaunchMembership(
  existing: readonly BoardTask[],
  launch: FailedLaunchIdentity,
  now = isoNow(),
): { tasks: BoardTask[]; changed: boolean; moves: FailedLaunchTaskMove[] } {
  const moves: FailedLaunchTaskMove[] = [];
  const launchKey = launch.clientAttemptId ?? launch.launchId;
  let changed = false;
  const tasks = existing.map((task) => {
    if (task.origin?.kind === "launch" && (task.origin.key === launchKey || task.origin.key === launch.launchId)) return task;
    let matched = false;
    let restoreInbox = false;
    const assignments = task.assignments.map((assignment) => {
      if (assignment.state !== "linked" || assignment.launchId !== launch.launchId) return assignment;
      if (launch.conversationId && assignment.conversationId && assignment.conversationId !== launch.conversationId) return assignment;
      matched = true;
      restoreInbox ||= assignment.statusBeforeLink === undefined || assignment.statusBeforeLink === "inbox";
      return { ...assignment, state: "failed" as const, error: launch.error?.trim() || "launch failed", at: now };
    });
    if (!matched) return task;
    changed = true;
    const status = statusOnRefusedStart({ ...task, assignments }, restoreInbox);
    moves.push({ taskId: task.id, from: task.status, to: status });
    return { ...task, status, assignments, updatedAt: now };
  });
  return { tasks: changed ? tasks : existing.slice(), changed, moves };
}

export interface FailedLaunchTaskMove {
  taskId: string;
  from: TaskStatus;
  to: TaskStatus;
}

/** {@link failUnstartedLaunchMembership} against the task store. */
export function commitFailedLaunchMembership(launch: FailedLaunchIdentity, filePath?: string): FailedLaunchTaskMove[] {
  return mutateTasks((tasks) => {
    const result = failUnstartedLaunchMembership(tasks, launch);
    return { tasks: result.changed ? result.tasks : undefined, result: result.moves };
  }, filePath);
}

/* ------------------------------------------------------------------------- */
/* Starts without a launch                                                    */
/* ------------------------------------------------------------------------- */

/** Applies the start rule to the tasks of a cloud submission, which opens no
    launch: no assignment row, and no named writer. The task records the start
    in the same write as its status, so a repeated call for one attempt changes
    nothing, whatever happened to the caller's own record in between. */
export function commitCloudTaskStart(key: string, taskIds: readonly string[], assertCurrent: () => void): Promise<void> {
  return mutateTasksAsync((tasks) => {
    assertCurrent();
    const now = isoNow();
    let changed = false;
    const next = tasks.map((task) => {
      if (!taskIds.includes(task.id) || task.cloudStarts?.some((start) => start.key === key)) return task;
      changed = true;
      const status = statusOnStart(task.status);
      return { ...task, status, cloudStarts: [...task.cloudStarts ?? [], { key, from: task.status }],
        updatedAt: status === task.status ? task.updatedAt : now };
    });
    return { tasks: changed ? next : undefined, result: undefined };
  });
}

/** Takes that start back wherever it is recorded, under the rule a refused
    launch follows. The record goes with it, so a resumed submission of the same
    attempt starts its tasks again. */
export function withdrawCloudTaskStart(key: string, assertCurrent: () => void): Promise<void> {
  return mutateTasksAsync((tasks) => {
    assertCurrent();
    const now = isoNow();
    let changed = false;
    const next = tasks.map((task) => {
      const start = task.cloudStarts?.find((candidate) => candidate.key === key);
      if (!start) return task;
      changed = true;
      const { cloudStarts, ...rest } = task;
      const others = cloudStarts!.filter((candidate) => candidate !== start);
      const kept: BoardTask = others.length ? { ...rest, cloudStarts: others } : rest;
      const status = statusOnRefusedStart(kept, start.from === "inbox");
      return { ...kept, status, updatedAt: status === task.status ? task.updatedAt : now };
    });
    return { tasks: changed ? next : undefined, result: undefined };
  });
}

/* ------------------------------------------------------------------------- */
/* Import of scanned conversations                                            */
/* ------------------------------------------------------------------------- */

export const ADMISSION_BATCH = 50;

/** Transcripts the board would draw: real files (never a launch placeholder)
    with a project to belong to. Children are admitted too — into the task
    their parent holds — so a child's membership is canonical, never only the
    band the projection draws it under. */
export function admissibleConversation(entry: FileEntry): boolean {
  if (!entry.project || !entry.path || entry.path.startsWith("spawn:")) return false;
  if (entry.root !== "claude-projects" && entry.root !== "codex-sessions") return false;
  if (entry.path.includes("/subagents/")) return false;
  /* A rotation's summarizer and a one-line probe mint no task of their own. */
  return internalConversationKind(entry) === null;
}

/** How long a transcript may sit untouched, with no process behind it, before
    the admission treats its conversation as over. */
export const CONVERSATION_ENDED_AFTER_MS = 30 * 60_000;

/**
 * Whether no agent is left to name this conversation's task: nothing runs
 * behind it and its transcript has been quiet past the bound. The backfill
 * that adopted months-old sessions on 2026-09-20 gave each a placeholder
 * waiting for a first action that could never come.
 */
export function conversationEnded(entry: Pick<FileEntry, "proc" | "activity" | "mtime">, nowMs: number): boolean {
  if (entry.proc === "running" || entry.activity === "live") return false;
  return nowMs - entry.mtime * 1000 >= CONVERSATION_ENDED_AFTER_MS;
}

interface CoveredIndex {
  conversationIds: Set<string>;
  paths: Set<string>;
  /** Launch id / client attempt id → tasks holding that launch's assignment. */
  launches: Map<string, string[]>;
}

function coveredBy(tasks: readonly BoardTask[]): CoveredIndex {
  const index: CoveredIndex = { conversationIds: new Set(), paths: new Set(), launches: new Map() };
  for (const task of tasks) {
    for (const assignment of task.assignments) {
      if (assignment.state === "failed") continue;
      if (assignment.conversationId) index.conversationIds.add(assignment.conversationId);
      if (assignment.path) index.paths.add(assignment.path);
      for (const key of [assignment.launchId, assignment.clientAttemptId]) {
        if (!key) continue;
        const list = index.launches.get(key) ?? [];
        if (!list.includes(task.id)) list.push(task.id);
        index.launches.set(key, list);
      }
    }
  }
  return index;
}

/** A launch whose membership was committed but whose identity write was lost
    still holds the receipt's attempt/launch key; the transcript's spawn card
    carries the same keys, so the assignment is repaired instead of duplicated. */
function launchTasksFor(index: CoveredIndex, entry: FileEntry): string[] {
  const keys = [entry.spawn?.launchId, entry.spawn?.clientAttemptId].filter((key): key is string => Boolean(key));
  const tasks = new Set<string>();
  for (const key of keys) for (const id of index.launches.get(key) ?? []) tasks.add(id);
  return [...tasks];
}

const isCovered = (index: CoveredIndex, entry: Pick<FileEntry, "path" | "conversationId">) =>
  Boolean(entry.conversationId && index.conversationIds.has(entry.conversationId)) || index.paths.has(entry.path);

/**
 * Plan the admissions one reconcile pass should write: at most `batch`
 * conversations without any task membership. A pipeline or review flow without
 * a recorded task claims one fallback task for its container and binds every
 * stage conversation it materialized; a pipeline that already carries task ids
 * covers its stage conversations by that record. Roots get one placeholder
 * titled from their first prompt, already named when the conversation has
 * ended ({@link conversationEnded}); helpers and probes get none
 * (`internalConversations.ts`). A child joins the task its parent holds: it
 * is planned once the parent is covered (already held, or planned earlier in
 * this pass), so parent and child never split across two placeholders; a
 * child whose parent transcript is gone gets its own placeholder.
 */
export function planAdmissions(
  entries: readonly FileEntry[],
  tasks: readonly BoardTask[],
  pipelines: readonly Pipeline[],
  batch = ADMISSION_BATCH,
  nowMs = Date.now(),
): MembershipInput[] {
  const covered = coveredBy(tasks);
  const plans: MembershipInput[] = [];
  const claimed = new Set<string>();
  const byPath = new Map(entries.map((entry) => [entry.path, entry] as const));
  const entryFor = (attempt: { agentPath: string | null; conversationId: string | null }) =>
    (attempt.agentPath ? byPath.get(attempt.agentPath) : undefined)
      ?? (attempt.conversationId ? entries.find((entry) => entry.conversationId === attempt.conversationId) : undefined);
  for (const pipeline of pipelines) {
    if (pipeline.hiddenAt) continue;
    const attempts = pipeline.runs.flatMap((run) => run.attempts);
    const members = attempts.map(entryFor).filter((entry): entry is FileEntry => Boolean(entry));
    for (const member of members) claimed.add(member.path);
    if (pipeline.taskIds.length) continue;
    for (const member of members) {
      if (isCovered(covered, member) || plans.length >= batch) continue;
      plans.push({
        project: member.project,
        origin: { kind: "pipeline", key: pipeline.id },
        title: pipeline.task,
        identity: { conversationId: member.conversationId ?? null, path: member.path, engine: member.engine === "claude" || member.engine === "codex" ? member.engine : null },
      });
      covered.paths.add(member.path);
      if (member.conversationId) covered.conversationIds.add(member.conversationId);
    }
  }
  const cover = (entry: FileEntry) => {
    covered.paths.add(entry.path);
    if (entry.conversationId) covered.conversationIds.add(entry.conversationId);
  };
  const plan = (entry: FileEntry, inherit: MembershipIdentity[]) => {
    const repair = launchTasksFor(covered, entry);
    if (repair.length) {
      plans.push({
        project: entry.project,
        origin: { kind: "launch", key: entry.spawn?.clientAttemptId ?? entry.spawn?.launchId ?? entry.path },
        identity: { launchId: entry.spawn?.launchId ?? null, clientAttemptId: entry.spawn?.clientAttemptId ?? null, conversationId: entry.conversationId ?? null, path: entry.path },
        explicitTaskIds: repair,
      });
    } else {
      plans.push({
        project: entry.project,
        origin: { kind: "conversation", key: entry.conversationId ?? entry.path },
        title: entry.title,
        ...(conversationEnded(entry, nowMs) ? { titled: true } : {}),
        identity: { conversationId: entry.conversationId ?? null, path: entry.path, engine: entry.engine === "claude" || entry.engine === "codex" ? entry.engine : null },
        ...(inherit.length ? { inherit } : {}),
      });
    }
    cover(entry);
  };
  for (const entry of entries) {
    if (plans.length >= batch) break;
    if (entry.parent || claimed.has(entry.path) || !admissibleConversation(entry) || isCovered(covered, entry)) continue;
    plan(entry, []);
  }
  for (const entry of entries) {
    if (plans.length >= batch) break;
    if (!entry.parent || claimed.has(entry.path) || !admissibleConversation(entry) || isCovered(covered, entry)) continue;
    const parent = byPath.get(entry.parent);
    if (parent && !isCovered(covered, parent)) continue;
    plan(entry, parent ? [{ conversationId: parent.conversationId ?? null, path: parent.path }] : []);
  }
  return plans;
}

/** Apply one reconcile pass of admissions to a task snapshot. */
export function admitConversations(tasks: readonly BoardTask[], plans: readonly MembershipInput[], deps: { now?: () => string; id?: () => string } = {}): { tasks: BoardTask[]; admitted: number } {
  let current = tasks.slice();
  let admitted = 0;
  for (const plan of plans) {
    const result = ensureTaskMembership(current, plan, deps);
    if (!result.ok || !result.changed) continue;
    current = result.tasks;
    admitted += 1;
  }
  return { tasks: current, admitted };
}

/** Durable controller pass: bounded, serialized, never from a read-only GET. */
export function admitScannedConversations(entries: readonly FileEntry[], pipelines: readonly Pipeline[], filePath?: string): number {
  return mutateTasks((tasks) => {
    const plans = planAdmissions(entries, tasks, pipelines);
    if (!plans.length) return { tasks: undefined, result: 0 };
    const outcome = admitConversations(tasks, plans);
    return { tasks: outcome.admitted ? outcome.tasks : undefined, result: outcome.admitted };
  }, filePath);
}

/* ------------------------------------------------------------------------- */
/* First-action refinement                                                   */
/* ------------------------------------------------------------------------- */

export interface RefineTaskInput {
  /** Server-derived caller identity: the conversation that holds membership. */
  callerConversationId: string;
  /** Optional explicit task; otherwise every pending task the caller belongs to. */
  taskId?: string | null;
  text: string;
}

export type RefineOutcome =
  | { ok: true; tasks: BoardTask[]; refined: { taskId: string; result: "applied" | "replayed" | "already-named" }[] }
  | { ok: false; error: string; status: number };

const TITLE_MAX = 80;
const DESCRIPTION_MAX_LINES = 2;

/** A short first line (the title) plus at most two concise lines. */
export function normalizeRefinement(text: string): string | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const title = lines[0];
  if (!title) return null;
  const shortTitle = title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
  const description = lines.slice(1, 1 + DESCRIPTION_MAX_LINES);
  return [shortTitle, ...description].join("\n");
}

/**
 * The agent's one-shot task naming (#1586). Only a conversation that holds the
 * task's membership may refine it, exactly once per placeholder: the same
 * caller replaying the same text gets the prior result, a different text after
 * a refinement or an operator edit gets "already-named", and a task the caller
 * does not belong to is refused. Nothing is created and no other field moves.
 */
export function refineTask(existing: readonly BoardTask[], input: RefineTaskInput, now = isoNow()): RefineOutcome {
  const text = normalizeRefinement(input.text);
  if (!text) return { ok: false, error: "refinement text is required", status: 400 };
  const caller = input.callerConversationId;
  const holds = (task: BoardTask) => task.assignments.some((assignment) => assignment.state !== "failed" && assignment.conversationId === caller);
  let targets: BoardTask[];
  if (input.taskId) {
    const task = existing.find((candidate) => candidate.id === input.taskId);
    if (!task) return { ok: false, error: "task not found", status: 404 };
    if (!holds(task)) return { ok: false, error: "only a conversation linked to the task may refine its title", status: 403 };
    targets = [task];
  } else {
    targets = existing.filter((task) => task.origin && holds(task));
    if (!targets.length) return { ok: false, error: "the calling conversation is not linked to a task", status: 404 };
  }
  const tasks = existing.slice();
  const refined: { taskId: string; result: "applied" | "replayed" | "already-named" }[] = [];
  for (const task of targets) {
    const index = tasks.findIndex((candidate) => candidate.id === task.id);
    const origin = task.origin;
    if (!origin || origin.refinement === "titled") {
      const replay = origin?.refinedBy === caller && origin.refinedText === text;
      refined.push({ taskId: task.id, result: replay ? "replayed" : "already-named" });
      continue;
    }
    /* A first-action refine is an explicit naming: the text may cross to a
       linked board (docs/design/linked-installs.md M.3). */
    tasks[index] = { ...task, text, chosen: true, origin: { ...origin, refinement: "titled", refinedBy: caller, refinedText: text }, updatedAt: now };
    refined.push({ taskId: task.id, result: "applied" });
  }
  return { ok: true, tasks, refined };
}
