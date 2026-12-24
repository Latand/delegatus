import path from "node:path";

import type { FileEntry } from "@/lib/types";

import { activeOperatorRequest } from "./operatorRequest";
import type { BoardTask, TaskAssignment } from "./types";

const ANCESTRY_MAX_DEPTH = 15;
const DEAD_SPAWN_ERROR = "agent did not start";

export interface ReconcileEnv {
  successorForPath?: (pathname: string, files: FileEntry[]) => string | null;
  pathForPanePid?: (panePid: number, files: FileEntry[]) => string | null;
  panePidAlive?: (panePid: number) => boolean;
  conversationIdForPath?: (pathname: string) => string | null;
  canonicalConversationId?: (conversationId: string) => string | null;
  pathForConversationId?: (conversationId: string) => string | null;
  /** Whether a launch's first message is confirmed delivered. Only the writer
      that persists this pass supplies it. */
  launchConfirmed?: (launchId: string) => boolean;
  now?: () => string;
}

function isMainClaudeSession(entry: FileEntry): boolean {
  if (entry.root !== "claude-projects" || !entry.path.endsWith(".jsonl")) return false;
  if (entry.path.includes(path.sep + "subagents" + path.sep)) return false;
  return entry.name.split(path.sep).length === 2;
}

export function defaultSuccessorForPath(pathname: string, files: FileEntry[]): string | null {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return successorFromIndex(pathname, byPath);
}

function successorFromIndex(pathname: string, byPath: ReadonlyMap<string, FileEntry>): string | null {
  const entry = byPath.get(pathname);
  if (!entry?.parent || entry.handoff) return null;
  const successor = byPath.get(entry.parent);
  if (!successor) return null;
  return isMainClaudeSession(entry) && isMainClaudeSession(successor) ? successor.path : null;
}

function terminalSuccessor(pathname: string, files: FileEntry[], successorForPath: ReconcileEnv["successorForPath"]): string | null {
  const nextFor = successorForPath ?? defaultSuccessorForPath;
  const seen = new Set<string>([pathname]);
  let current = pathname;
  let successor: string | null = null;
  for (;;) {
    const next = nextFor(current, files);
    if (!next || seen.has(next)) return successor;
    successor = next;
    current = next;
    seen.add(current);
  }
}

export function pathForPanePid(
  files: FileEntry[],
  panePid: number,
  parentPidOf: (pid: number) => number | null,
): string | null {
  if (!Number.isInteger(panePid) || panePid <= 0) return null;
  for (const file of files) {
    if (file.pid === null) continue;
    const seen = new Set<number>();
    for (let pid: number | null = file.pid; pid !== null && !seen.has(pid); pid = parentPidOf(pid)) {
      seen.add(pid);
      if (seen.size > ANCESTRY_MAX_DEPTH) break;
      if (pid === panePid) return file.path;
    }
  }
  return null;
}

function reconcileAssignment(
  assignment: TaskAssignment,
  files: FileEntry[],
  filesByPath: ReadonlyMap<string, FileEntry>,
  env: ReconcileEnv,
): { assignment: TaskAssignment; dirty: boolean } {
  let current = assignment;
  let dirty = false;
  if (current.conversationId) {
    const canonicalId = env.canonicalConversationId?.(current.conversationId) ?? current.conversationId;
    if (canonicalId !== current.conversationId) {
      current = { ...current, conversationId: canonicalId };
      dirty = true;
    }
  }
  if (current.path && !current.conversationId) {
    const conversationId = env.conversationIdForPath?.(current.path)
      ?? filesByPath.get(current.path)?.conversationId
      ?? null;
    if (conversationId) { current = { ...current, conversationId }; dirty = true; }
  }
  const at = env.now?.() ?? new Date().toISOString();
  if (current.path) {
    const ownedPath = current.conversationId ? env.pathForConversationId?.(current.conversationId) ?? null : null;
    const successor = ownedPath ?? terminalSuccessor(current.path, files, env.successorForPath);
    if (successor && successor !== current.path) {
      /* A handoff that follows its agent into a resumed transcript stays a
         handoff — the routing moved, but nothing was ever auto-delivered. */
      const state = current.state === "handoff" || current.state === "linked" ? current.state : "delivered";
      return { assignment: { ...current, path: successor, state, error: null, at }, dirty: true };
    }
    return { assignment: current, dirty };
  }

  if (current.panePid !== null) {
    const attributed = env.pathForPanePid?.(current.panePid, files) ?? null;
    if (attributed) {
      const conversationId = env.conversationIdForPath?.(attributed)
        ?? filesByPath.get(attributed)?.conversationId
        ?? null;
      return {
        assignment: {
          ...current,
          path: attributed,
          ...(conversationId ? { conversationId } : {}),
          state: "delivered",
          error: null,
          at,
        },
        dirty: true,
      };
    }
    const alive = env.panePidAlive?.(current.panePid) ?? true;
    if (!alive && current.state !== "failed") {
      return { assignment: { ...current, state: "failed", error: DEAD_SPAWN_ERROR, at }, dirty: true };
    }
  }
  return { assignment: current, dirty };
}

/** The row with its launch's start recorded, once the launch is confirmed. A
    reserved membership row says nothing about whether anything ran. */
function withLaunchStart(assignment: TaskAssignment, filesByPath: ReadonlyMap<string, FileEntry>, env: ReconcileEnv): TaskAssignment {
  if (assignment.startedAt || assignment.state === "failed" || !assignment.launchId || !env.launchConfirmed?.(assignment.launchId)) return assignment;
  const transcript = assignment.path ?? (assignment.conversationId ? env.pathForConversationId?.(assignment.conversationId) ?? null : null);
  return { ...assignment, startedAt: (transcript ? filesByPath.get(transcript)?.sessionStartedAt : null) ?? assignment.at };
}

export function reconcileTasks<Tasks extends readonly BoardTask[]>(files: FileEntry[], tasks: Tasks, env: ReconcileEnv = {}): { tasks: Tasks | BoardTask[]; dirty: boolean } {
  let dirty = false;
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const indexedEnv: ReconcileEnv = env.successorForPath
    ? env
    : { ...env, successorForPath: (pathname) => successorFromIndex(pathname, filesByPath) };
  const reconciled = tasks.map((task) => {
    let taskDirty = false;
    let started = false;
    /* The seat's ageing is the one reader of a start, so only its tasks pay
       for the lookup. */
    const aged = task.status !== "done" && !!activeOperatorRequest(task);
    const assignments = task.assignments.map((assignment) => {
      const result = reconcileAssignment(assignment, files, filesByPath, indexedEnv);
      if (result.dirty) taskDirty = true;
      if (!aged) return result.assignment;
      const stamped = withLaunchStart(result.assignment, filesByPath, indexedEnv);
      if (stamped !== result.assignment) started = true;
      return stamped;
    });
    if (!taskDirty && !started) return task;
    dirty = true;
    /* Recording a start is no edit of the card: its age stays. */
    return { ...task, assignments, ...(taskDirty ? { updatedAt: indexedEnv.now?.() ?? new Date().toISOString() } : {}) };
  });
  return { tasks: dirty ? reconciled : tasks, dirty };
}
