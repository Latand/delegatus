import { isLegatusProject } from "@/lib/projects/serviceProject";
import { taskDeclaration, acceptTaskSchema, retainAccountingHold } from "./accounting";
import { textLengthError } from "@/lib/textLimits";
import { matchesShortId } from "@/lib/shortIds";
import crypto from "node:crypto";
import { readFindingKey } from "./finding";
import { canonicalProject } from "@/lib/projects/aliases";

import { holdParks, validateTaskHoldInput, readTaskHold, storedTaskHold } from "./hold";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import { resolvedPrototypeSummary } from "@/lib/prototypeReview/read";
import { isTaskAttachment } from "./attachments";
import { taskRevision } from "./revision";
import { taskMutationView } from "./mutationView";
import { defaultTaskDue, isoNow, storedDueHistory } from "./helpers";
import { readDueStep, TASK_DUE_LIMIT_MOVE, TASK_DUE_STEP_FORMS, TASK_DUE_STEP_MOVE, type TaskDueStep } from "./dueStep";
import { hasUndeliveredDecision, TaskDecisionUndeliveredError } from "./decisionCompletion";
import { withTaskCompletion } from "./completion";
import { countBoardTasks, taskShowsOnBoard } from "./boardVisibility";
import { admissionSnapshot } from "./groupHide";
import { readTaskColorInput } from "./colorRule";
import { readTaskIconInput } from "./taskIcon";
import { readTaskPriorityInput } from "./priority";
import { readTaskSummaryInput } from "./summary";
import { readTaskSteps } from "./steps";
import { readTaskProgress } from "./progress";
import { activeOperatorRequest, readOperatorRequestWrite, stampedOperatorRequest, type OperatorRequestRule, type OperatorRequestStamp } from "./operatorRequest";
import { assignmentAdmissionOrigin, assignmentIdentity, ensureTaskMembership, identityHeldBy, type MembershipIdentity } from "./membership";
import { applyLineEdits, LINE_EDIT_KEYS, type LineEdits } from "@/lib/lineEdits";
import type { PauseResumeActor } from "@/lib/pauseResumeActor";
import { editStoredWorkLinks, normalizeWorkLinkInput, workLinkInputs, type NormalizedWorkLink, type StoredWorkLink, type WorkLinkKind, type WorkLinkVia } from "@/lib/forge/workLinks";
import { TASK_NOTE_LIMIT, type TaskNoteAuthor, LAUNCH_NOT_STARTED_ERROR, TASK_COLORS, TASK_DETAILS_LIMIT, TASK_PRIORITIES, TASK_TEXT_LIMIT, type AssignmentRef, type BoardTask, type TaskAttachment, type TaskAssignment, type TaskBoardVisibility, type TaskColor, type TaskGroupHidden, type TaskOperatorRequest, type TaskSource, type TaskStatus } from "./types";

/* The caps live beside the type, which a client component can import without
   pulling this module's node dependencies into the browser bundle. */
export { TASK_DETAILS_LIMIT, TASK_TEXT_LIMIT } from "./types";
/**
 * How many bands one project's board may carry (#1627).
 *
 * A DISPLAY bound, and only that: it counts the tasks the board draws, never
 * the rows the task file stores. The stored list is a history — since #1614
 * every task that has nothing on the canvas keeps its row and its place in the
 * task list with `board: "hidden"` — and a history has no cap here, so a
 * project with hundreds of finished tasks can still take a new one. What is
 * bounded is the vertical stack of bands that made the board unusable in the
 * first place.
 *
 * The number is unchanged from the row cap it replaces.
 */
export const BOARD_TASKS_PER_PROJECT_LIMIT = 300;
/** How many recent create receipts are kept for `clientRequestId` replay. Sized
    to the double-tap / retry-after-timeout window; a replay older than the cap
    can mint a twin (documented, durability beyond the cap is deferred). */
export const RECENT_CREATES_CAP = 100;

export type TaskRefusal = { ok: false; error: string; status: number; code?: string; field?: string };
const WAITING_OPERATOR_NOTE = 'Waiting is for operator actions. Use hold kind "operator" and name the action the operator needs to take.';

export type TaskCommandResult =
  /* `notes` says what a write normalized instead of refusing. */
  | { ok: true; tasks: BoardTask[]; task: BoardTask; notes?: string[] }
  | TaskRefusal;

/** A `clientRequestId → taskId` receipt, persisted in `tasks.json` so a replay
    survives a server restart. Oldest entries evict past {@link RECENT_CREATES_CAP}. */
export interface RecentCreate {
  clientRequestId: string;
  taskId: string;
  matched?: boolean;
}

export type CreateTaskResult =
  | { ok: true; tasks: BoardTask[]; task: BoardTask; recentCreates: RecentCreate[]; replay: boolean; matched?: boolean; notes?: string[] }
  | TaskRefusal;

export interface CreateTaskInput {
  status?: unknown;
  accounting?: unknown;
  /** Integer estimate from 0 to 100; null leaves it absent. */
  progress?: unknown;
  findingKey?: unknown;
  note?: unknown;
  hold?: unknown;
  project?: unknown;
  text?: unknown;
  /** Agent-facing context, kept out of the human description (#1834). An
      absent or blank value creates a task with no details at all. */
  details?: unknown;
  steps?: unknown;
  placement?: unknown;
  pos?: unknown;
  dueAt?: unknown;
  dueTz?: unknown;
  attachments?: unknown;
  clientRequestId?: unknown;
  source?: unknown;
  /** Optional board membership of the new task's band. Omitted creates a task
      the board shows; `"hidden"` creates it off the board, which is how a
      caller records work while the board is full. */
  board?: unknown;
  /** A lucide icon name (#2102), read by `readTaskIconInput`: one that names
      no icon creates the task without one and adds a note to the answer. */
  icon?: unknown;
  /** A colour label, read by `readTaskColorInput`: one that is no task colour
      creates the task without one and adds a note to the answer. */
  color?: unknown;
  /** high, normal or low, read by `readTaskPriorityInput`: one that is no
      priority creates a normal task and adds a note to the answer. */
  priority?: unknown;
  /** `{ askedAt, quote, via? }` marks the task as the operator's own ask;
      accepted only from a transport that passes a caller rule. */
  operatorRequest?: unknown;
  operatorRequestClearReason?: unknown;
}

export interface PatchTaskInput {
  /** `{ askedAt, quote, via? }` marks or repeats the operator's ask; `null`
      clears the mark. Needs the transport's caller rule. */
  operatorRequest?: unknown;
  operatorRequestClearReason?: unknown;
  /** Explicit acceptance against the criteria frozen at creation. */
  accept?: unknown;
  summary?: unknown;
  /** Integer estimate from 0 to 100; null clears, omitted preserves it. */
  progress?: unknown;
  dueReason?: unknown;
  /** The concrete step a late move of the date commits to (`dueStep.ts`). */
  dueStep?: unknown;
  findingKey?: unknown;
  /** Dashboard undo only, accepted with operator authority and both fences. */
  restoreHold?: unknown;
  hold?: unknown;
  /** Short status note for the operator; null or blank clears it. */
  note?: unknown;
  expectedProject?: unknown;
  expectedRevision?: unknown;
  text?: unknown;
  /** Agent-facing context (#1834). A string sets or replaces it; `null` or an
      empty string clears it. Omitted leaves it exactly as stored, so an update
      carrying only `details` never touches `text` and the reverse. */
  details?: unknown;
  steps?: unknown;
  /** One-line edits to the stored `details` (#1845), applied in the order
      replaceLine, removeLine, appendLine against the value this write reads
      under the task store's lock, so a one-line change never resends the
      field and never loses a concurrent edit to another line. A prefix that
      matches more or fewer than one line is refused and nothing is stored.
      Not combined with `details`. */
  replaceLine?: unknown;
  removeLine?: unknown;
  appendLine?: unknown;
  status?: unknown;
  placement?: unknown;
  pos?: unknown;
  dueAt?: unknown;
  dueTz?: unknown;
  board?: unknown;
  /** One of `TASK_COLORS`, or "none" to clear the label. Leaves `updatedAt`
      unchanged when it is the whole patch (with `hide`). */
  color?: unknown;
  /** A lucide icon name (#2102); `null`, "" or "none" clears it. A name that
      is no lucide icon clears it too, with a note in the answer, never a
      refusal. Presentation, like `color`: `updatedAt` stays. */
  icon?: unknown;
  /** high, normal or low; `null` or "" is normal. Presentation, like `color`:
      it orders the Inbox and leaves `updatedAt`. */
  priority?: unknown;
  /** `true` hides the task's whole group from the kanban board, `false` shows
      it again. Requires the revision fence. Leaves `updatedAt` unchanged when
      it is the whole patch (with `color`). */
  hide?: unknown;
  /** PRs or issues to attach by hand (#2059): `#123`, `123`, `PR 123`,
      `owner/repo#123` or a github.com URL, one or a list. Add and remove sets,
      so two writers never replace each other's list. Presentation only, with
      `color` and `hide`. */
  attachLinks?: unknown;
  detachLinks?: unknown;
  /** `pr` or `issue`: overrides the guess for every attached link. */
  linkKind?: unknown;
}

/** What `attachLinks`/`detachLinks` need to know about the task's repository
    and the forge cache; the command itself stays pure. */
export interface TaskWorkLinkContext {
  repository: string | null;
  kindOf?: (repository: string, number: number) => WorkLinkKind | null;
  canonical?: (repository: string) => string;
  /** The evidence a link the task's pipelines discovered carries, so detaching
      it answers why nothing changed. */
  autoVia?: (link: NormalizedWorkLink) => WorkLinkVia[] | null;
}

/** What a hide asks of the caller that can see the orchestrator seats: whether
    this task holds the project's seat conversation. `unknown` when the seat
    record cannot be read, which refuses the hide rather than guessing. */
export type SeatHolding = "holds" | "free" | "unknown";

export interface PatchTaskOptions {
  /** Trusted transport attribution, never read from the request body. */
  noteAuthor?: TaskNoteAuthor;
  requirePlacementGuards?: boolean;
  hasBoardMembers?: (task: BoardTask) => boolean;
  /** Who is writing: the operator's dashboard or an agent's tool call. */
  actor?: TaskGroupHidden["by"];
  conversationId?: string;
  /** Required for `hide: true`; without it the hide is refused. */
  seatHolding?: (task: BoardTask) => SeatHolding;
  /** For attachLinks/detachLinks; without it a bare number cannot be resolved. */
  workLinks?: (task: BoardTask) => TaskWorkLinkContext;
  /** The lane a `dueStep` names, when the transport can read lanes; null when
      there is no such lane. Without it the step's shape alone is checked. */
  dueStepLane?: (pipelineId: string) => { project: string; state: string; taskIds: readonly string[] } | null;
  /** See {@link TaskCommandDeps.explicit}: a text written without it is private. */
  explicit?: boolean;
  /** Internal system cards that must remain visible may occupy an overflow band. */
  allowBoardOverflow?: boolean;
  /** Internal keyed admission; transports never populate this callback. */
  boardTaskCount?: (project: string, now: number) => number;
  /** Trusted transport attribution of a status change, never read from the
      request body. Without it a changed status records no writer. */
  statusActor?: PauseResumeActor;
  /** Who may write `operatorRequest`; without it the field is refused. */
  operatorRequestRule?: OperatorRequestRule;
  /** Marks an unmarked task this write moves from inbox to assigned. */
  operatorRequestStamp?: OperatorRequestStamp;
  /** Refuses a close of an operator request that carries no note. */
  closeNeedsNote?: boolean;
}

/** Injected so the pure command can ask the store whether an attachment ref's
    bytes actually exist; defaults to "trust the ref" for unit tests. */
export interface TaskCommandDeps {
  noteAuthor?: TaskNoteAuthor;
  actor?: "operator" | "agent";
  conversationId?: string;
  now?: () => string;
  /** Agent tool creates require an explicit future date; system callers omit this. */
  requireDue?: boolean;
  /** Operator creates receive a fresh default when the date was omitted. */
  defaultDue?: boolean;
  /** The transport supplies the operator zone, with the server zone as fallback. */
  dueTimeZone?: string;
  id?: () => string;
  attachmentExists?: (att: TaskAttachment) => boolean;
  /** Whether a hidden task still holds something the board draws — the answer
      only a caller that can see the resolved bands has. Defaults to "no", which
      counts exactly the bands the board was ASKED to draw; see
      {@link countBoardTasks} for why guessing it from stored rows is worse than
      not answering. */
  hasBoardMembers?: (task: BoardTask) => boolean;
  seatHolding?: (task: BoardTask) => SeatHolding;
  /** A person or an agent chose the text (the task routes, the MCP tools):
      it may cross to a linked board. Every other writer leaves it private
      (docs/design/linked-installs.md M.3). */
  explicit?: boolean;
  /** Internal system cards that must remain visible may occupy an overflow band. */
  allowBoardOverflow?: boolean;
  /** Internal keyed admission; transports never populate this callback. */
  boardTaskCount?: (project: string, now: number) => number;
  /** Trusted transport attribution of the create; see {@link PatchTaskOptions.statusActor}. */
  statusActor?: PauseResumeActor;
  /** See {@link PatchTaskOptions.operatorRequestRule}. */
  operatorRequestRule?: OperatorRequestRule;
  /** Marks a fresh create on a path where the server knows the operator asked. */
  operatorRequestStamp?: OperatorRequestStamp;
}

/** The refusal both admission paths give when the board is full. */
function boardFullError(field: "board" | "project"): TaskRefusal {
  return {
    ok: false,
    error: `The board already shows ${BOARD_TASKS_PER_PROJECT_LIMIT} task bands for this project. Hide a band you no longer need, or keep this task off the board with board: "hidden".`,
    status: 409,
    code: "TASK_BOARD_FULL",
    field,
  };
}

export type SpawnEngine = "claude" | "codex";

function normalizeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text : null;
}

function normalizeProject(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const project = value.trim();
  return project ? project : null;
}

function positionError(value: unknown): TaskRefusal {
  const pos = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const field = !pos ? "pos" : typeof pos.x !== "number" || !Number.isFinite(pos.x) ? "pos.x" : "pos.y";
  return { ok: false, error: `${field} must be ${field === "pos" ? "an object with finite x and y" : "a finite number"}`, status: 400, code: "TASK_INVALID_FIELD", field };
}

function normalizePos(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const pos = value as { x?: unknown; y?: unknown };
  if (typeof pos.x !== "number" || !Number.isFinite(pos.x)) return null;
  if (typeof pos.y !== "number" || !Number.isFinite(pos.y)) return null;
  return { x: pos.x, y: pos.y };
}

function normalizeStatus(value: unknown): TaskStatus | null {
  return value === "inbox" || value === "assigned" || value === "blocked" || value === "done" ? value : null;
}

function normalizeColor(value: unknown): TaskColor | "none" | null {
  return value === "none" || (typeof value === "string" && (TASK_COLORS as readonly string[]).includes(value)) ? value as TaskColor | "none" : null;
}

function normalizeBoardVisibility(value: unknown): TaskBoardVisibility | null {
  return value === "shown" || value === "hidden" ? value : null;
}

/** Client-writable placement values; `auto` is server-reserved (#17). */
function normalizePlacement(value: unknown): "pinned" | "unplaced" | null {
  return value === "pinned" || value === "unplaced" ? value : null;
}

/** True when the IANA zone is one `Intl` accepts without throwing. */
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

type DueResult = { ok: true; dueAt?: string; dueTz?: string } | { ok: false; error: string };

/** `dueAt`/`dueTz` are both-or-neither. `dueAt` must round-trip `Date.parse`
    and `dueTz` must be a real IANA zone. Returns the canonical UTC instant. */
function normalizeDue(dueAt: unknown, dueTz: unknown): DueResult {
  const hasAt = dueAt !== undefined && dueAt !== null;
  const hasTz = dueTz !== undefined && dueTz !== null;
  if (!hasAt && !hasTz) return { ok: true };
  if (hasAt !== hasTz) return { ok: false, error: "dueAt and dueTz must be set together" };
  if (typeof dueAt !== "string" || typeof dueTz !== "string") return { ok: false, error: "invalid deadline" };
  const parsed = Date.parse(dueAt);
  if (!Number.isFinite(parsed)) return { ok: false, error: "invalid dueAt" };
  if (!isValidTimeZone(dueTz)) return { ok: false, error: "invalid dueTz" };
  return { ok: true, dueAt: new Date(parsed).toISOString(), dueTz };
}

/**
 * The bounds on a later date (`dueStep.ts`), for an agent writing to a task that
 * stays open: from the third move a concrete step, from the fifth no move at
 * all. A write that finishes the task is its fate and is never held back.
 * `counted` says the move is held to those bounds before the date has passed,
 * so it has to count towards them.
 */
function admitDueMove(task: BoardTask, input: PatchTaskInput, options: PatchTaskOptions, postponed: boolean, move: number):
  { ok: true; step?: TaskDueStep; counted: boolean } | TaskRefusal {
  const given = input.dueStep === undefined || input.dueStep === null ? null : readDueStep(input.dueStep);
  if (given && !given.ok) return { ok: false, status: 400, code: "TASK_DUE_STEP_REQUIRED", field: "dueStep", error: given.error };
  const step = given?.step;
  const free = { ok: true as const, counted: false, ...(step ? { step } : {}) };
  if (options.actor !== "agent" || !postponed || (input.status ?? task.status) === "done") return free;
  if (move >= TASK_DUE_LIMIT_MOVE) {
    return { ok: false, status: 409, code: "TASK_DUE_LIMIT", field: "dueAt", error: `This task's date has already moved ${move - 1} times, so it cannot move again. Decide its fate: finish the work and mark it done, or close it (status done, with a note saying what was dropped). Only the operator can move its date now.` };
  }
  if (move < TASK_DUE_STEP_MOVE) return free;
  if (!step) {
    return { ok: false, status: 400, code: "TASK_DUE_STEP_REQUIRED", field: "dueStep", error: `This would be move ${move} of this task's date. From move ${TASK_DUE_STEP_MOVE} a move must name a concrete step: ${TASK_DUE_STEP_FORMS}. From move ${TASK_DUE_LIMIT_MOVE} the date no longer moves.` };
  }
  if (step.pipelineId && options.dueStepLane) {
    const lane = options.dueStepLane(step.pipelineId);
    const refuse = (why: string) => ({ ok: false as const, status: 400, code: "TASK_DUE_STEP_REQUIRED", field: "dueStep", error: why });
    if (!lane || canonicalProject(lane.project) !== canonicalProject(task.project) && !lane.taskIds.includes(task.id)) return refuse(`No pipeline ${step.pipelineId} belongs to this task's project; name the lane the step is about.`);
    if (lane.state === "closed" || step.action === "launch" && lane.state === "completed") return refuse(`Pipeline ${step.pipelineId} is ${lane.state}, so it is no ${step.action} step; name a live one.`);
  }
  return { ok: true, step, counted: true };
}

/** Pure date admission, shared by pre-receipt MCP admission and the locked write. */
export function taskDuePatch(task: BoardTask, input: PatchTaskInput, now: string, options: PatchTaskOptions = {}):
  { ok: true; patch: Partial<BoardTask> } | TaskRefusal {
  const patch: Partial<BoardTask> = {};
  if (Object.hasOwn(input, "dueAt") || Object.hasOwn(input, "dueTz")) {
    if (input.dueAt === null && input.dueTz === undefined) {
      patch.dueAt = undefined;
      patch.dueTz = undefined;
    } else {
      const due = normalizeDue(input.dueAt, input.dueTz ?? (input.dueAt ? task.dueTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined));
      if (!due.ok) return { ok: false, error: due.error, status: 400 };
      patch.dueAt = due.dueAt;
      patch.dueTz = due.dueTz;
    }
    if (options.actor === "agent" && !patch.dueAt) {
      return { ok: false, status: 400, code: "TASK_DUE_REQUIRED", field: "dueAt", error: "Only the operator can clear a due date" };
    }
    if (patch.dueAt) {
      const next = Date.parse(patch.dueAt);
      if (options.actor === "agent" && next <= Date.parse(now)) {
        return { ok: false, status: 400, code: "TASK_DUE_PAST", field: "dueAt", error: "dueAt must be in the future" };
      }
      const reason = typeof input.dueReason === "string" ? input.dueReason.trim() : undefined;
      const slip = !!task.dueAt && Date.parse(task.dueAt) <= Date.parse(now) && next > Date.parse(task.dueAt);
      if (slip && options.actor === "agent" && (!reason || reason.length > 200)) {
        return { ok: false, status: 400, code: "TASK_DUE_REASON_REQUIRED", field: "dueReason", error: typeof input.dueReason === "string" ? textLengthError("dueReason", reason?.length ?? 0, 200, "UTF-16 code units", 1) : "A slip needs a dueReason string of 1–200 UTF-16 code units after trimming" };
      }
      if (input.dueReason !== undefined && (typeof input.dueReason !== "string" || (reason?.length ?? 0) > 200)) {
        return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field: "dueReason", error: typeof input.dueReason === "string" ? textLengthError("dueReason", reason?.length ?? 0, 200, "UTF-16 code units") : "dueReason must be a string" };
      }
      const history = storedDueHistory(task.dueHistory) ?? { firstAt: task.dueAt ?? patch.dueAt, slips: 0 };
      const admitted = admitDueMove(task, input, options, !!task.dueAt && next > Date.parse(task.dueAt), history.slips + 1);
      if (!admitted.ok) return admitted;
      patch.dueHistory = slip || admitted.counted ? { ...history, slips: history.slips + 1, last: {
        at: now, from: task.dueAt!, to: patch.dueAt, by: options.actor ?? "operator",
        ...(reason ? { reason } : {}), ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        ...(admitted.step ? { step: admitted.step } : {}),
      } } : history;
    } else patch.dueHistory = undefined;
  }

  return { ok: true, patch };
}

type AttachmentsResult = { ok: true; attachments?: TaskAttachment[] } | TaskRefusal;

function normalizeAttachments(value: unknown, exists: (att: TaskAttachment) => boolean): AttachmentsResult {
  if (value === undefined || value === null) return { ok: true };
  if (!Array.isArray(value)) return { ok: false, error: "invalid attachments", status: 400 };
  if (value.length === 0) return { ok: true };
  const attachments: TaskAttachment[] = [];
  for (const item of value) {
    if (!isTaskAttachment(item)) return { ok: false, error: "invalid attachment ref", status: 400 };
    if (!exists(item)) return { ok: false, error: "attachment not found in store", status: 400 };
    attachments.push(item);
  }
  return { ok: true, attachments };
}

function normalizeSource(value: unknown): TaskSource | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Partial<TaskSource>;
  if (typeof source.path !== "string" || !source.path.trim()) return null;
  if (source.ts !== null && typeof source.ts !== "string") return null;
  if (typeof source.text !== "string" || !source.text.trim()) return null;
  if (typeof source.fingerprint !== "string" || !source.fingerprint.trim()) return null;
  if (source.engine !== "claude" && source.engine !== "codex") return null;
  return {
    path: source.path,
    ts: source.ts,
    text: source.text,
    fingerprint: source.fingerprint,
    engine: source.engine,
  };
}

function textLimitError(actual: number): { ok: false; error: string; status: number } {
  return { ok: false, error: textLengthError("text", actual, TASK_TEXT_LIMIT, "UTF-16 code units"), status: 400 };
}

type DetailsResult = { ok: true; details?: string } | TaskRefusal;

/** Agent-facing `details` (#1834): a string is trimmed and capped, and a blank
    one is no details at all — the same value an absent field leaves. */
function normalizeDetails(value: unknown): DetailsResult {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string") {
    return { ok: false, error: "details must be a string", status: 400, code: "TASK_INVALID_FIELD", field: "details" };
  }
  const details = value.trim();
  if (!details) return { ok: true };
  if (details.length > TASK_DETAILS_LIMIT) {
    return { ok: false, error: textLengthError("details", details.length, TASK_DETAILS_LIMIT, "UTF-16 code units"), status: 400, code: "TASK_INVALID_FIELD", field: "details" };
  }
  return { ok: true, details };
}

export function createTask(
  existing: BoardTask[],
  input: CreateTaskInput,
  recentCreates: RecentCreate[] = [],
  deps: TaskCommandDeps = {},
): CreateTaskResult {
  const view = taskMutationView(existing);
  if (view) {
    const rows = new Map<string, BoardTask>();
    const request = typeof input.clientRequestId === "string" ? input.clientRequestId.trim() : null;
    const receipt = request ? recentCreates.find(row => row.clientRequestId === request) : undefined;
    const replay = receipt ? view.get(receipt.taskId) : null;
    if (replay) rows.set(replay.id, replay);
    if (!replay && typeof input.project === "string") {
      const key = readFindingKey(input.findingKey);
      const matched = key.ok && key.key !== undefined ? view.finding(input.project.trim(), key.key) : [];
      for (const row of matched) rows.set(row.id, row);
      if (!matched.length) {
        if (key.ok && key.key !== undefined) for (const row of view.completedFinding(input.project.trim(), key.key)) rows.set(row.id, row);
        if (input.accounting && typeof input.accounting === "object") {
          for (const id of [Reflect.get(input.accounting, "originalTaskId"), Reflect.get(input.accounting, "correctsTaskId")]) {
            const row = typeof id === "string" ? view.get(id) : null;
            if (row) rows.set(row.id, row);
          }
        }
      }
    }
    const result = createTask([...rows.values()], input, recentCreates, { ...deps,
      boardTaskCount: (project, now) => view.boardCount(project, now, deps.hasBoardMembers, deps.seatHolding),
    });
    if (result.ok && !result.replay && !result.matched && view.get(result.task.id)) throw new Error("duplicate persisted task id");
    return result.ok ? { ...result, tasks: result.replay ? existing : view.replace(result.task) } : result;
  }
  let project = normalizeProject(input.project);
  if (!project) return { ok: false, error: "project is required", status: 400 };
  if (isLegatusProject(project)) return { ok: false, error: "the service project has no board", status: 400 };
  const text = normalizeText(input.text);
  if (!text) return { ok: false, error: "task text is required", status: 400 };
  if (text.length > TASK_TEXT_LIMIT) return textLimitError(text.length);
  const details = normalizeDetails(input.details);
  if (!details.ok) return details;
  const now = deps.now?.() ?? isoNow();
  const progress = Object.hasOwn(input, "progress")
    ? readTaskProgress(input.progress, now, deps.statusActor ?? taskProgressActor(deps))
    : { ok: true as const, progress: undefined };
  if (!progress.ok) return progress;

  if (deps.requireDue && (input.dueAt === undefined || input.dueAt === null || input.dueAt === "")) {
    return { ok: false, error: "A dueAt date is required for a new task", status: 400, code: "TASK_DUE_REQUIRED", field: "dueAt" };
  }

  /* Idempotency: a replayed create (double-tap, retry after a lost response)
     returns the task the first attempt made instead of minting a twin. */
  const clientRequestId = typeof input.clientRequestId === "string" && input.clientRequestId.trim() ? input.clientRequestId.trim() : null;
  if (clientRequestId) {
    const prior = recentCreates.find((entry) => entry.clientRequestId === clientRequestId);
    if (prior) {
      const task = existing.find((item) => item.id === prior.taskId);
      /* The task may have been deleted since; a replay then behaves as a fresh
         create rather than resurrecting a phantom. */
      if (task) return { ok: true, tasks: existing, task, recentCreates, replay: true, ...(prior.matched !== undefined ? { matched: prior.matched } : {}) };
    }
  }

  const findingKey = readFindingKey(input.findingKey);
  if (!findingKey.ok) return findingKey;
  const key = findingKey.key;
  // Keyed admission uses the same project identity the store persists.
  if (key !== undefined) project = canonicalProject(project);
  const receipt = (taskId: string, matched = false): RecentCreate[] => clientRequestId
    ? [...recentCreates.filter(entry => entry.clientRequestId !== clientRequestId), { clientRequestId, taskId, ...(key !== undefined ? { matched } : {}) }].slice(-RECENT_CREATES_CAP)
    : recentCreates;
  if (key !== undefined) {
    const prior = existing.find(task => task.project === project && task.findingKey === key && task.status !== "done");
    if (prior) {
      // A recurring report preserves the estimate unless it supplies a new one.
      const updated = patchTask(existing, prior.id, { note: input.note ?? null,
        ...(Object.hasOwn(input, "progress") ? { progress: input.progress } : {}),
        ...(input.operatorRequest !== undefined ? { operatorRequest: input.operatorRequest } : {}),
        ...(input.operatorRequestClearReason !== undefined ? { operatorRequestClearReason: input.operatorRequestClearReason } : {}),
      }, now, deps);
      if (!updated.ok) return updated;
      const task: BoardTask = { ...updated.task, finding: { ...prior.finding, count: (prior.finding?.count ?? 1) + 1, lastSeenAt: now } };
      return { ok: true, tasks: updated.tasks.map(row => row.id === task.id ? task : row), task, recentCreates: receipt(task.id, true), replay: false, matched: true };
    }
  }

  const pos = normalizePos(input.pos);
  if (Object.hasOwn(input, "pos") && !pos) return positionError(input.pos);
  /* Placement omitted stays back-compatible: a `pos` means `pinned`, none is an
     error (the legacy create path always sent a pos). */
  const placement = normalizePlacement(input.placement) ?? (pos ? "pinned" : null);
  if (input.placement !== undefined && placement === null) {
    return { ok: false, error: "invalid placement", status: 400 };
  }
  if (placement === "pinned" && !pos) return { ok: false, error: "task position is required", status: 400, code: "TASK_INVALID_FIELD", field: "pos" };
  if (placement === "unplaced" && pos) return { ok: false, error: "unplaced task must not carry a position", status: 400, code: "TASK_INVALID_FIELD", field: "pos" };
  if (placement === null) return { ok: false, error: "task position is required", status: 400, code: "TASK_INVALID_FIELD", field: "pos" };

  const zone = deps.dueTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const due = deps.defaultDue && (input.dueAt === undefined || input.dueAt === null)
    ? { ok: true as const, ...defaultTaskDue(Date.parse(now), zone) }
    : normalizeDue(input.dueAt, (deps.requireDue || deps.defaultDue) && input.dueAt != null ? input.dueTz ?? zone : input.dueTz);
  if (!due.ok) return { ok: false, error: due.error, status: 400 };
  if (deps.requireDue && due.dueAt && Date.parse(due.dueAt) <= Date.parse(now)) {
    return { ok: false, error: "dueAt must be in the future", status: 400, code: "TASK_DUE_PAST", field: "dueAt" };
  }
  const attachments = normalizeAttachments(input.attachments, deps.attachmentExists ?? (() => true));
  if (!attachments.ok) return attachments;

  const source = normalizeSource(input.source);
  if (source === null) return { ok: false, error: "invalid task source", status: 400 };
  const icon = Object.hasOwn(input, "icon") ? readTaskIconInput(input.icon) : { kind: "clear" as const };
  const color = readTaskColorInput(input.color);
  const priority = readTaskPriorityInput(input.priority);

  const board = Object.hasOwn(input, "board") ? normalizeBoardVisibility(input.board) : undefined;
  if (board === null) return { ok: false, error: "invalid board visibility", status: 400, code: "TASK_INVALID_FIELD", field: "board" };
  const notes: string[] = [];
  const steps = readTaskSteps(input.steps, now, deps.actor ?? "operator", deps.conversationId, [], notes);
  if (!steps.ok) return steps;
  /* The bound is on bands, so only a task that will occupy one is counted
     against it: a task created off the board joins the history, which has no
     cap, and no durable identity is ever refused to keep a display small.
     The getter consults seats only if the shared rule reaches an expired row. */
  if (!deps.allowBoardOverflow && board !== "hidden" && (deps.boardTaskCount?.(project, Date.parse(now)) ?? countBoardTasks(existing, project, deps.hasBoardMembers ?? (() => false), (task) => ({ now: Date.parse(now), get holdsSeat() { return deps.seatHolding?.(task) === "holds"; } }))) >= BOARD_TASKS_PER_PROJECT_LIMIT) {
    return boardFullError("project");
  }

  const holdError = validateTaskHoldInput(input.hold, "hold", (steps.steps ?? []).map(step => step.id));
  if (holdError) return holdError;
  const hold = readTaskHold(input.hold ?? (input.status === "blocked" ? { kind: "unstated" } : undefined),
    now, deps.actor ?? "operator", undefined, deps.conversationId, notes);
  const parks = hold && holdParks(hold);
  if (input.status === "blocked" && !parks && deps.actor === "agent") notes.push(WAITING_OPERATOR_NOTE);
  const declaration = taskDeclaration(input.accounting, project, now, hold, existing, canonicalProject);
  if (!declaration.ok) return declaration;
  let operatorRequest: TaskOperatorRequest | undefined;
  if (input.operatorRequest !== undefined || input.operatorRequestClearReason !== undefined) {
    const written = readOperatorRequestWrite(input, undefined, project, now, deps.operatorRequestRule);
    if (!written.ok) return written;
    operatorRequest = written.operatorRequest;
  } else {
    const stamp = deps.operatorRequestStamp?.(project);
    if (stamp) operatorRequest = stampedOperatorRequest(stamp, now);
  }
  const id = deps.id?.() ?? crypto.randomUUID();
  const previous = key === undefined ? undefined : existing
    .filter(row => row.project === project && row.findingKey === key && row.status === "done")
    .sort((a, b) => (b.finding?.lastSeenAt ?? b.updatedAt).localeCompare(a.finding?.lastSeenAt ?? a.updatedAt))[0];
  let task: BoardTask = {
    accounting: declaration.accounting,
    id,
    project,
    ...(key !== undefined ? { findingKey: key, finding: {
      count: 1, lastSeenAt: now,
      ...(previous ? { previousTaskId: previous.id } : {}),
    } } : {}),
    status: parks ? "blocked" : "inbox",
    ...(progress.progress ? { progress: progress.progress } : {}),
    ...(deps.statusActor ? { statusBy: { actor: structuredClone(deps.statusActor), from: null, at: now } } : {}),
    ...(hold ? { hold } : {}),
    text,
    ...(details.details ? { details: details.details } : {}),
    ...(steps.steps ? { steps: steps.steps } : {}),
    placement,
    ...(placement === "pinned" && pos ? { pos } : {}),
    ...(due.dueAt ? { dueAt: due.dueAt, dueTz: due.dueTz, dueHistory: { firstAt: due.dueAt, slips: 0 } } : {}),
    ...(attachments.attachments ? { attachments: attachments.attachments } : {}),
    ...(source ? { source } : {}),
    ...(board ? { board } : {}),
    ...(icon.kind === "set" ? { icon: icon.icon } : {}),
    ...(color.kind === "set" ? { color: color.color } : {}),
    ...(priority.kind === "set" ? { priority: priority.priority } : {}),
    ...(deps.explicit ? { chosen: true as const } : {}),
    ...(operatorRequest ? { operatorRequest } : {}),
    assignments: [],
    createdAt: now,
    updatedAt: now,
  };
  if (key !== undefined && Object.hasOwn(input, "note")) {
    const noted = patchTask([task], id, { note: input.note }, now, deps);
    if (!noted.ok) return noted;
    task = noted.task;
  }
  const nextRecent = receipt(id);
  notes.push(...[icon, color, priority].flatMap((field) => field.kind === "clamped" ? [field.note] : []));
  return { ok: true, tasks: [...existing, task], task, recentCreates: nextRecent, replay: false, ...(key !== undefined ? { matched: false } : {}), ...(notes.length ? { notes } : {}) };
}

/** Presentation of a task, never work on it: `updatedAt` stays (see below). A
    progress estimate carries its own `setAt`, so reporting one moves no age either. */
const PRESENTATION_KEYS: ReadonlySet<string> = new Set(["color", "icon", "priority", "hide", "attachLinks", "detachLinks", "linkKind", "progress"]);

function editTaskWorkLinks(
  task: BoardTask,
  input: PatchTaskInput,
  now: string,
  options: PatchTaskOptions,
): { ok: true; links: StoredWorkLink[]; changed: boolean } | TaskRefusal {
  const refusal = (error: string, field: string, status = 400, code = "TASK_INVALID_FIELD"): TaskRefusal => ({ ok: false, error, status, code, field });
  if (input.linkKind !== undefined && input.linkKind !== "pr" && input.linkKind !== "issue") return refusal("linkKind must be pr or issue", "linkKind");
  const context = options.workLinks?.(task) ?? { repository: null };
  const normalize = (field: "attachLinks" | "detachLinks") => {
    const links: NormalizedWorkLink[] = [];
    for (const raw of workLinkInputs(input[field])) {
      const normalized = normalizeWorkLinkInput(raw, {
        repository: context.repository,
        kind: field === "attachLinks" ? input.linkKind as WorkLinkKind | undefined : undefined,
        kindOf: context.kindOf,
      });
      if (!normalized.ok) return refusal(normalized.error, field);
      links.push(normalized.link);
    }
    return links;
  };
  const attach = normalize("attachLinks");
  if (!Array.isArray(attach)) return attach;
  const detach = normalize("detachLinks");
  if (!Array.isArray(detach)) return detach;
  if (!attach.length && !detach.length) return { ok: true, links: task.workLinks ?? [], changed: false };
  const edit = editStoredWorkLinks(task.workLinks, attach, detach, { now, addedBy: options.actor ?? "operator", canonical: context.canonical }, context.autoVia);
  if (!edit.ok) return refusal(edit.error, edit.code === "WORK_LINK_AUTO" ? "detachLinks" : "attachLinks", edit.status, edit.code);
  return { ok: true, links: edit.links, changed: edit.changed };
}

function taskProgressActor(options: Pick<PatchTaskOptions, "actor" | "conversationId">): PauseResumeActor {
  return options.actor === "agent"
    ? { kind: "agent", role: null, conversationId: options.conversationId ?? null }
    : { kind: "operator" };
}

export function patchTask(existing: BoardTask[], id: string, input: PatchTaskInput, now = isoNow(), options: PatchTaskOptions = {}): TaskCommandResult {
  const view = taskMutationView(existing);
  if (view) {
    const task = view.get(id);
    const rows = new Map<string, BoardTask>();
    if (task) {
      rows.set(id, task);
      const key = Object.hasOwn(input, "findingKey") ? input.findingKey : task.findingKey;
      if (typeof key === "string") for (const row of view.finding(task.project, key)) rows.set(row.id, row);
    }
    const result = patchTask([...rows.values()], id, input, now, { ...options,
      boardTaskCount: (project, now) => view.boardCount(project, now, options.hasBoardMembers, options.seatHolding),
    });
    return result.ok ? { ...result, tasks: view.replace(result.task) } : result;
  }
  const index = existing.findIndex((task) => task.id === id);
  if (index < 0) return { ok: false, error: "task not found", status: 404 };
  const task = existing[index]!;
  if (input.status === "done" && task.status !== "done" && hasUndeliveredDecision(task)) {
    const error = new TaskDecisionUndeliveredError();
    return { ok: false, status: error.status, code: error.code, field: "status", error: error.message };
  }
  /* A group hide is fenced on both surfaces: it is decided against the group
     the caller saw, and a group that changed since is the caller's to re-read. */
  const guardRequired = (options.requirePlacementGuards && (Object.hasOwn(input, "pos") || Object.hasOwn(input, "placement")))
    || Object.hasOwn(input, "hide") || Object.hasOwn(input, "restoreHold") || Object.hasOwn(input, "accept");
  if (guardRequired || Object.hasOwn(input, "expectedProject") || Object.hasOwn(input, "expectedRevision")) {
    for (const field of ["expectedProject", "expectedRevision"] as const) {
      if (typeof input[field] !== "string" || !input[field].trim()) {
        return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field, error: `${field} must be a non-empty string copied from the current task` };
      }
    }
    if (input.expectedProject !== task.project) {
      return { ok: false, status: 409, code: "TASK_PROJECT_MISMATCH", field: "expectedProject", error: "expectedProject does not match the current task project; read the task and reconsider the request" };
    }
    if (!matchesShortId(taskRevision(task), input.expectedRevision as string)) {
      return { ok: false, status: 409, code: "TASK_REVISION_MISMATCH", field: "expectedRevision", error: "expectedRevision is stale; read the task and reconsider the request" };
    }
  }
  const notes: string[] = [];
  const patch: Partial<BoardTask> = {};
  if (Object.hasOwn(input, "accounting")) return { ok: false, status: 400, field: "accounting", error: "task accounting declaration is immutable" };
  if (Object.hasOwn(input, "accept")) {
    const acceptance = acceptTaskSchema.safeParse(input.accept);
    if (!acceptance.success || !task.accounting?.criteria || !task.accounting.readyAt)
      return { ok: false, status: 400, field: "accept", error: "acceptance requires creation criteria, ready time and evidence" };
    if (!task.accounting.accepted) patch.accounting = { ...task.accounting,
      accepted: { at: now, evidence: acceptance.data.evidence, by: options.actor ?? "operator" } };
  }
  if (Object.hasOwn(input, "summary")) {
    const author = options.noteAuthor ?? (options.actor === "agent" ? { kind: "agent" as const, conversationId: null } : { kind: "operator" as const });
    const summary = readTaskSummaryInput(input.summary, now, author);
    if (!summary.ok) return summary;
    patch.summary = summary.summary;
  }
  if (Object.hasOwn(input, "progress")) {
    const progress = readTaskProgress(input.progress, now, options.statusActor ?? taskProgressActor(options));
    if (!progress.ok) return progress;
    patch.progress = progress.progress;
  }
  if (Object.hasOwn(input, "findingKey")) {
    const key = readFindingKey(input.findingKey);
    if (!key.ok) return key;
    patch.findingKey = key.key;
    if (key.key !== task.findingKey) patch.finding = key.key === undefined ? undefined : { count: 1, lastSeenAt: now };
  }
  if (Object.hasOwn(input, "note")) {
    if (input.note !== null && typeof input.note !== "string") {
      return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field: "note", error: "note must be a string or null" };
    }
    const text = typeof input.note === "string" ? input.note.replace(/\s+/g, " ").trim() : "";
    if (text.length > TASK_NOTE_LIMIT) {
      return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field: "note", error: textLengthError("note", text.length, TASK_NOTE_LIMIT, "UTF-16 code units") };
    }
    const author = options.noteAuthor ?? (options.actor === "agent" ? { kind: "agent" as const, conversationId: null } : { kind: "operator" as const });
    patch.note = text ? { text, author, updatedAt: now } : undefined;
  }

  if (Object.hasOwn(input, "text")) {
    const text = normalizeText(input.text);
    if (!text) return { ok: false, error: "task text is required", status: 400 };
    if (text.length > TASK_TEXT_LIMIT) return textLimitError(text.length);
    patch.text = text;
    patch.chosen = options.explicit ? true : undefined;
    /* An operator's edit names a placeholder for good: a later agent
       refinement returns "already named" instead of overwriting it (#1586). */
    if (existing[index]!.origin?.refinement === "pending" && text !== existing[index]!.text) {
      patch.origin = { ...existing[index]!.origin!, refinement: "titled" };
    }
  }
  /* Its own field, so it is set, replaced and cleared on its own: a patch
     carrying only `details` leaves `text` byte for byte, and a patch carrying
     only `text` leaves `details` (#1834). */
  if (Object.hasOwn(input, "details")) {
    const details = normalizeDetails(input.details);
    if (!details.ok) return details;
    patch.details = details.details;
  }
  const lineEditKeys = LINE_EDIT_KEYS.filter((key) => Object.hasOwn(input, key) && input[key] !== undefined);
  if (lineEditKeys.length > 0) {
    if (Object.hasOwn(input, "details")) {
      return { ok: false, error: "send either details or line edits (replaceLine, removeLine, appendLine), not both", status: 400, code: "TASK_INVALID_FIELD", field: "details" };
    }
    const edits = Object.fromEntries(lineEditKeys.map((key) => [key, input[key]])) as LineEdits;
    const edited = applyLineEdits(task.details, edits, "the details");
    if (!edited.ok) return { ok: false, error: edited.error, status: 400, code: "TASK_INVALID_FIELD", field: edited.field };
    /* Stored as edited: trimming the whole field, as a whole-field write does,
       would strip the indent of the line an edit uncovers at the top. */
    if (edited.value !== null && edited.value.length > TASK_DETAILS_LIMIT) {
      return { ok: false, error: textLengthError("details", edited.value.length, TASK_DETAILS_LIMIT, "UTF-16 code units"), status: 400, code: "TASK_INVALID_FIELD", field: "details" };
    }
    patch.details = edited.value ?? undefined;
  }
  if (Object.hasOwn(input, "status")) {
    const status = normalizeStatus(input.status);
    if (!status) return { ok: false, error: "invalid task status", status: 400 };
    patch.status = status;
  }
  if (Object.hasOwn(input, "steps")) {
    const steps = readTaskSteps(input.steps, now, options.actor ?? "operator", options.conversationId, task.steps, notes);
    if (!steps.ok) return steps;
    patch.steps = steps.steps;
  }
  const restoringHold = Object.hasOwn(input, "restoreHold");
  const writingHold = Object.hasOwn(input, "hold");
  const ownerColumn = (): TaskStatus => task.assignments.some(a => ["delivered", "spawning", "handoff", "linked"].includes(a.state)) ? "assigned" : "inbox";
  const hasCurrentDecision = (writingHold || patch.status === "blocked")
    && (task.prototypeReviews?.length || task.prototypeReviewReplica || task.prototypeReview)
    && prototypeWaitsOnOperator(resolvedPrototypeSummary(task), task);
  if (restoringHold) {
    if (options.actor !== "operator" || Object.hasOwn(input, "hold")) return { ok: false, status: 400, error: "restoreHold is reserved for fenced operator undo" };
    patch.hold = storedTaskHold(input.restoreHold, notes);
    if (input.restoreHold !== null && !patch.hold) return { ok: false, status: 400, error: "invalid hold snapshot" };
    // Undo restores provenance and hold data; it cannot restore a Waiting
    // placement for work whose next action belongs to the seat or an agent.
    if (patch.status === "blocked" && (!patch.hold || !(holdParks(patch.hold) || hasCurrentDecision))) patch.status = ownerColumn();
  }
  if (writingHold) {
    const resultingSteps = Object.hasOwn(patch, "steps") ? patch.steps : task.steps;
    const holdError = validateTaskHoldInput(input.hold, "hold", (resultingSteps ?? []).map(step => step.id));
    if (holdError) return holdError;
    patch.hold = readTaskHold(input.hold, now, options.actor ?? "operator", task.hold, options.conversationId, notes);
    // A new operator action must not inherit the age of a form already answered.
    if (patch.hold?.kind === "operator" && (task.hold?.kind !== "operator" || patch.hold.note !== task.hold.note)) {
      patch.hold.since = now;
    }
    if (patch.hold?.kind === "operator" && !patch.hold.note.trim() && !hasCurrentDecision
      && (patch.status === "blocked" || !patch.status && task.status === "blocked")) {
      patch.status = ownerColumn();
      notes.push(WAITING_OPERATOR_NOTE);
    }
  } else if (patch.status === "blocked" && !restoringHold) {
    const hold = task.hold;
    if (hold && (holdParks(hold) || options.actor === "agent")) patch.hold = hold;
    else patch.hold = readTaskHold(hold ?? { kind: "unstated" }, now, options.actor ?? "operator", hold, options.conversationId);
  }
  if (!restoringHold && patch.status !== "done") {
    const parks = patch.hold && (holdParks(patch.hold) || patch.hold.kind === "operator" && hasCurrentDecision);
    if (patch.status === "blocked" && !parks) {
      patch.status = ownerColumn();
      if (options.actor === "agent") notes.push(WAITING_OPERATOR_NOTE);
    } else if (writingHold && parks) {
      patch.status = "blocked";
    } else if (writingHold && !patch.status && task.status === "blocked") {
      patch.status = ownerColumn();
    }
  }
  if ((patch.status ?? task.status) === "done" ||
    (patch.status && patch.status !== "blocked" && !Object.hasOwn(patch, "hold"))) patch.hold = undefined;
  if (Object.hasOwn(input, "pos")) {
    const pos = normalizePos(input.pos);
    if (!pos) return positionError(input.pos);
    /* A pos always pins: place-on-map and free drags both land here, so an
       unplaced task that gets a position becomes pinned in the same PATCH, and
       the collision pass then leaves it exactly where the user dropped it. */
    patch.pos = pos;
    patch.placement = "pinned";
  }
  /* Board membership of the band. Reversible either way, never a delete: the
     task keeps its row, its assignments and its place in the task list. */
  if (Object.hasOwn(input, "board")) {
    const board = normalizeBoardVisibility(input.board);
    if (!board) return { ok: false, error: "invalid board visibility", status: 400, code: "TASK_INVALID_FIELD", field: "board" };
    /* Restoring a band is the board's other admission (#1627), so it answers to
       the same bound as a create — otherwise the cap would only ever move a
       task's growth from one control to the other. A task that already occupies
       a band takes no new slot, so re-asserting `shown` is never refused, and
       neither is hiding one; and because the count is taken from the snapshot
       this call was handed, the serialized read-modify-write around it (see
       `mutateTasks`) is what stops two writers taking the last slot at once. */
    const hasMembers = options.hasBoardMembers ?? (() => false);
    const visibility = { now: Date.parse(now), get holdsSeat() { return options.seatHolding?.(task) === "holds"; } };
    const candidate = withTaskCompletion({ ...task, ...patch, board, updatedAt: now }, task);
    if (!options.allowBoardOverflow && board === "shown" && taskShowsOnBoard(candidate, hasMembers(candidate), visibility)
      && !taskShowsOnBoard(task, hasMembers(task), visibility)
      && (options.boardTaskCount?.(task.project, Date.parse(now)) ?? countBoardTasks(existing, task.project, hasMembers, (row) => ({ now: Date.parse(now), get holdsSeat() { return options.seatHolding?.(row) === "holds"; } }))) >= BOARD_TASKS_PER_PROJECT_LIMIT) {
      return boardFullError("board");
    }
    patch.board = board;
  }
  if (Object.hasOwn(input, "color")) {
    const color = normalizeColor(input.color);
    if (!color) return { ok: false, error: `color must be one of none, ${TASK_COLORS.join(", ")}`, status: 400, code: "TASK_INVALID_FIELD", field: "color" };
    patch.color = color === "none" ? undefined : color;
  }
  if (Object.hasOwn(input, "priority")) {
    const priority = readTaskPriorityInput(input.priority);
    if (priority.kind === "clamped") return { ok: false, error: `priority must be one of ${TASK_PRIORITIES.join(", ")}`, status: 400, code: "TASK_INVALID_FIELD", field: "priority" };
    patch.priority = priority.kind === "set" ? priority.priority : undefined;
  }
  if (Object.hasOwn(input, "icon")) {
    const icon = readTaskIconInput(input.icon);
    patch.icon = icon.kind === "set" ? icon.icon : undefined;
    if (icon.kind === "clamped") notes.push(icon.note);
  }
  /* Hiding a group writes the hide and nothing else: no assignment, runtime,
     pipeline, flow, delivery or process state is touched, by design. */
  if (Object.hasOwn(input, "hide")) {
    if (input.hide !== true && input.hide !== false) return { ok: false, error: "hide must be true or false", status: 400, code: "TASK_INVALID_FIELD", field: "hide" };
    if (input.hide) {
      const holding = options.seatHolding ? options.seatHolding(task) : "unknown";
      if (holding === "holds") {
        return { ok: false, status: 409, code: "TASK_HIDE_PROTECTED", field: "hide", error: "this task holds the project's orchestrator seat conversation, which stays on the board; it cannot be hidden" };
      }
      if (holding === "unknown") {
        return { ok: false, status: 503, code: "TASK_HIDE_UNVERIFIED", field: "hide", error: "the orchestrator seat record could not be read, so the hide was not applied; try again" };
      }
      patch.groupHidden = { at: now, by: options.actor ?? "operator", admitted: admissionSnapshot(task.assignments) };
    } else {
      patch.groupHidden = undefined;
    }
  }
  if (Object.hasOwn(input, "placement")) {
    const placement = normalizePlacement(input.placement);
    if (!placement) return { ok: false, error: "invalid placement", status: 400 };
    /* Pinned needs a position: either supplied in this PATCH or already held. */
    if (placement === "pinned" && !patch.pos && !task.pos) {
      return { ok: false, error: "task position is required", status: 400, code: "TASK_INVALID_FIELD", field: "pos" };
    }
    patch.placement = placement;
  }
  if (Object.hasOwn(input, "attachLinks") || Object.hasOwn(input, "detachLinks")) {
    const edited = editTaskWorkLinks(task, input, now, options);
    if (!edited.ok) return edited;
    if (edited.changed) patch.workLinks = edited.links.length ? edited.links : undefined;
  }
  const due = taskDuePatch(task, input, now, options);
  if (!due.ok) return due;
  Object.assign(patch, due.patch);

  if (input.operatorRequest !== undefined || input.operatorRequestClearReason !== undefined) {
    const written = readOperatorRequestWrite(input, task.operatorRequest, task.project, now, options.operatorRequestRule);
    if (!written.ok) return written;
    if (written.operatorRequest) patch.operatorRequest = written.operatorRequest;
  }
  /* The stored mark counts too: clearing it in the closing call takes the
     note from nobody. */
  if (options.closeNeedsNote && patch.status === "done" && task.status !== "done" && !patch.note
    && (activeOperatorRequest(task) || activeOperatorRequest(patch))) {
    return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field: "note", error: "this task is an operator request: close it with a note in the same call" };
  }

  const candidateKey = Object.hasOwn(patch, "findingKey") ? patch.findingKey : task.findingKey;
  if (candidateKey !== undefined && (patch.status ?? task.status) !== "done"
    && existing.some(row => row.id !== id && row.project === task.project && row.status !== "done" && row.findingKey === candidateKey)) {
    return { ok: false, status: 409, code: "TASK_FINDING_KEY_CONFLICT", field: "findingKey", error: "an open task in this project already holds findingKey" };
  }

  /* A colour label, an icon, a priority or a group hide is presentation of the task, never
     work on it: `updatedAt` stays, so the board's ranking and age and the seat tick's
     reading of card movement (its quiet guard, its "assigned, nothing started
     it" window) are unchanged by them. The revision still moves, because it
     hashes every field, so the fence and board freshness keep working, and a
     hide records its own instant in `groupHidden.at`. */
  const presentationOnly = Object.keys(input).every((key) => PRESENTATION_KEYS.has(key) || key === "expectedProject" || key === "expectedRevision")
    && Object.keys(input).some((key) => PRESENTATION_KEYS.has(key));
  if (task.accounting && !task.accounting.readyAt && (patch.status === "inbox" || patch.status === "assigned"))
    patch.accounting = { ...task.accounting, ...patch.accounting, readyAt: now };
  const updated: BoardTask = withTaskCompletion({ ...task, ...patch, updatedAt: presentationOnly ? task.updatedAt : now }, task);
  if (updated.accounting) updated.accounting = structuredClone(updated.accounting);
  retainAccountingHold(updated);
  if (task.status === "inbox" && updated.status === "assigned" && !activeOperatorRequest(updated)) {
    const stamp = options.operatorRequestStamp?.(task.project);
    if (stamp) updated.operatorRequest = stampedOperatorRequest(stamp, now);
  }
  if (Object.hasOwn(patch, "board")) {
    delete updated.boardAutoHidden;
    updated.boardChoice = true;
  }
  const reaffirmedAssignment = patch.status === "assigned" && task.status === "assigned"
    && options.statusActor?.kind === "operator"
    && Object.keys(input).every(key => ["status", "expectedProject", "expectedRevision"].includes(key));
  if (updated.status !== task.status || reaffirmedAssignment) {
    if (options.statusActor) updated.statusBy = { actor: structuredClone(options.statusActor), from: task.status, at: now };
    else delete updated.statusBy;
  }
  /* An explicit clear leaves `undefined` fields on the spread; drop them so the
     persisted row and its validator agree that the deadline is gone. */
  if (Object.hasOwn(patch, "dueAt") && patch.dueAt === undefined) {
    delete updated.dueAt;
    delete updated.dueTz;
    delete updated.dueHistory;
  }
  if (Object.hasOwn(patch, "note") && patch.note === undefined) delete updated.note;
  if (Object.hasOwn(patch, "summary") && patch.summary === undefined) delete updated.summary;
  if (Object.hasOwn(patch, "progress") && patch.progress === undefined) delete updated.progress;
  if (Object.hasOwn(patch, "findingKey") && patch.findingKey === undefined) delete updated.findingKey;
  if (Object.hasOwn(patch, "finding") && patch.finding === undefined) delete updated.finding;
  if (updated.placement === "unplaced") delete updated.pos;
  if (Object.hasOwn(patch, "hold") && patch.hold === undefined) delete updated.hold;
  if (Object.hasOwn(patch, "details") && patch.details === undefined) delete updated.details;
  if (Object.hasOwn(patch, "steps") && patch.steps === undefined) delete updated.steps;
  if (Object.hasOwn(patch, "color") && patch.color === undefined) delete updated.color;
  if (Object.hasOwn(patch, "icon") && patch.icon === undefined) delete updated.icon;
  if (Object.hasOwn(patch, "priority") && patch.priority === undefined) delete updated.priority;
  if (Object.hasOwn(patch, "groupHidden") && patch.groupHidden === undefined) delete updated.groupHidden;
  if (Object.hasOwn(patch, "workLinks") && patch.workLinks === undefined) delete updated.workLinks;
  if (Object.hasOwn(patch, "chosen") && patch.chosen === undefined) delete updated.chosen;
  const tasks = existing.slice();
  tasks[index] = updated;
  return { ok: true, tasks, task: updated, ...(notes.length ? { notes } : {}) };
}

export interface MembershipDeps {
  now?: () => string;
  id?: () => string;
}

/**
 * The conversations of `removed` rows that no remaining task still records,
 * each bound to a replacement placeholder in the same snapshot (#1586): every
 * board conversation belongs to a task, and unlinking or deleting must not
 * leave one outside every task between two writes. The replacement carries the
 * row's admission origin (its launch key, else the conversation), so a replay
 * of that launch converges on the replacement. `forbid` names the task a
 * replacement may not resolve to, which is the very task the row leaves.
 */
function replaceLostMemberships(
  tasks: BoardTask[],
  project: string,
  removed: readonly TaskAssignment[],
  forbid: string | null,
  deps: MembershipDeps,
): { ok: true; tasks: BoardTask[]; replacements: string[] } | TaskRefusal {
  let current = tasks;
  const replacements: string[] = [];
  for (const assignment of removed) {
    if (assignment.state === "failed") continue;
    const identity: MembershipIdentity | null = assignmentIdentity(assignment);
    const origin = assignmentAdmissionOrigin(assignment);
    if (!identity || !origin || identityHeldBy(current, identity)) continue;
    const result = ensureTaskMembership(current, { project, origin, identity }, deps);
    if (!result.ok) return result;
    if (forbid && result.taskIds.includes(forbid)) {
      return { ok: false, error: "this task is the conversation's own membership; link the conversation to another task first or delete the task", status: 409 };
    }
    current = result.tasks;
    replacements.push(...result.created);
  }
  return { ok: true, tasks: current, replacements };
}

/** Deletes a task. Conversations whose only membership it held are bound to
    replacement placeholders in the same snapshot; nothing is left unbound. */
export function deleteTask(existing: BoardTask[], id: string, deps: MembershipDeps = {}): { ok: true; tasks: BoardTask[]; replacements: string[] } | TaskRefusal {
  const task = existing.find((candidate) => candidate.id === id);
  if (!task) return { ok: false, error: "task not found", status: 404 };
  if (task.proactive) return { ok: false, error: "invented work retains its provenance; hide or reject it instead", status: 403 };
  const tasks = existing.filter((candidate) => candidate.id !== id);
  return replaceLostMemberships(tasks, task.project, task.assignments, null, deps);
}

/** Parse a usable assignment handle from the DELETE request body. */
export function assignmentRefFromBody(body: unknown): AssignmentRef | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as { launchId?: unknown; path?: unknown; conversationId?: unknown; panePid?: unknown };
  const ref: AssignmentRef = {};
  if (typeof record.launchId === "string" && record.launchId.trim()) ref.launchId = record.launchId.trim();
  if (typeof record.path === "string" && record.path.trim()) ref.path = record.path.trim();
  if (typeof record.conversationId === "string" && record.conversationId.trim()) {
    ref.conversationId = record.conversationId.trim();
  }
  if (typeof record.panePid === "number" && Number.isInteger(record.panePid) && record.panePid > 0) {
    ref.panePid = record.panePid;
  }
  return ref.launchId != null || ref.conversationId != null || ref.path != null || ref.panePid != null ? ref : null;
}

function assignmentMatchesRef(assignment: TaskAssignment, ref: AssignmentRef): boolean {
  /* The launch id predates any transcript path or conversation attribution, so
     it outranks the other handles — a pathless spawning assignment (no path,
     no conversation id, no pane) is only reachable through it. */
  if (ref.launchId != null) return assignment.launchId === ref.launchId;
  if (ref.conversationId != null) return assignment.conversationId === ref.conversationId;
  if (ref.path != null) return assignment.path === ref.path;
  if (ref.panePid != null) return assignment.panePid === ref.panePid;
  return false;
}

/**
 * Detach one assignment through its strongest available identity. A string
 * keeps the original path-based interface. An unmatched handle succeeds and
 * leaves the task object unchanged, which makes repeated recovery safe. When
 * the detached row was the conversation's last membership, a replacement
 * placeholder is bound in the same snapshot; detaching a conversation from the
 * placeholder that is its own admission is refused, because the replacement
 * would be that task again.
 */
export function removeAssignment(existing: BoardTask[], id: string, handle: string | AssignmentRef, now = isoNow(), deps: MembershipDeps = {}): TaskCommandResult {
  const index = existing.findIndex((task) => task.id === id);
  if (index < 0) return { ok: false, error: "task not found", status: 404 };
  const ref: AssignmentRef = typeof handle === "string" ? { path: handle } : handle;
  const task = existing[index]!;
  const assignments = task.assignments.filter((assignment) => !assignmentMatchesRef(assignment, ref));
  if (assignments.length === task.assignments.length) return { ok: true, tasks: existing, task };
  const removed = task.assignments.filter((assignment) => assignmentMatchesRef(assignment, ref));
  const updated: BoardTask = { ...task, assignments, updatedAt: now };
  const tasks = existing.slice();
  tasks[index] = updated;
  const replaced = replaceLostMemberships(tasks, task.project, removed, id, { now: () => now, ...deps });
  if (!replaced.ok) return replaced;
  return { ok: true, tasks: replaced.tasks, task: updated };
}


/**
 * Dismiss a launch that never produced a transcript (the card's «launch did
 * not start» row). Its assignment is marked failed rather than removed, so the
 * record of the attempt stays and no replacement placeholder is minted. A
 * placeholder task an agent launch created, still unnamed, with nothing else
 * live on it and no pipeline is marked done: that is the whole of the ghost
 * card. A task somebody named or a container's task keeps its status.
 */
export function dismissUnstartedLaunch(existing: BoardTask[], id: string, ref: AssignmentRef, now = isoNow(), options: { linkedPipeline?: boolean } = {}): TaskCommandResult {
  const index = existing.findIndex((task) => task.id === id);
  if (index < 0) return { ok: false, error: "task not found", status: 404 };
  if (ref.launchId == null && ref.conversationId == null) return { ok: false, error: "launchId or conversationId is required", status: 400 };
  const task = existing[index]!;
  let matched = false;
  const assignments = task.assignments.map((assignment) => {
    /* A launch that failed on its own is already a failed row carrying its
       error (#2170); dismissing it still records the dismissal. */
    if ((assignment.state === "failed" && assignment.error === LAUNCH_NOT_STARTED_ERROR) || !assignmentMatchesRef(assignment, ref)) return assignment;
    matched = true;
    return { ...assignment, state: "failed" as const, error: LAUNCH_NOT_STARTED_ERROR, at: now };
  });
  if (!matched) return { ok: true, tasks: existing, task };
  const placeholder = task.origin?.refinement === "pending" && (task.origin.kind === "launch" || task.origin.kind === "conversation");
  const settled = placeholder && !hasUndeliveredDecision(task) && !options.linkedPipeline && task.status !== "done" && assignments.every((assignment) => assignment.state === "failed");
  const updated: BoardTask = withTaskCompletion({ ...task, assignments, ...(settled ? { status: "done" as const } : {}), updatedAt: now }, task);
  const tasks = existing.slice();
  tasks[index] = updated;
  return { ok: true, tasks, task: updated };
}

export interface AssignmentPatch {
  launchId?: string | null;
  clientAttemptId?: string | null;
  conversationId?: string | null;
  path: string | null;
  panePid: number | null;
  state: TaskAssignment["state"];
  error: string | null;
  at: string;
  accountId?: string | null;
  engine?: "claude" | "codex" | null;
}

/** A task can own the same textual account id once per engine. */
export function pinnedAccountId(assignments: TaskAssignment[], engine: "claude" | "codex"): string | null {
  return assignments.find((assignment) => assignment.engine === engine && typeof assignment.accountId === "string")?.accountId ?? null;
}

export function mergeAssignments(assignments: TaskAssignment[], patches: AssignmentPatch[]): TaskAssignment[] {
  let next = assignments.slice();
  for (const patch of patches) {
    const index = next.findIndex((assignment) => {
      if (patch.launchId && assignment.launchId) return assignment.launchId === patch.launchId;
      if (patch.path !== null && assignment.path === patch.path) return true;
      return patch.path === null && patch.panePid !== null && assignment.path === null && assignment.panePid === patch.panePid;
      });
    const previous = index >= 0 ? next[index] : undefined;
    const launchId = patch.launchId !== undefined ? patch.launchId : previous?.launchId;
    const clientAttemptId = patch.clientAttemptId !== undefined ? patch.clientAttemptId : previous?.clientAttemptId;
    const conversationId = patch.conversationId !== undefined ? patch.conversationId : previous?.conversationId;
    const merged: TaskAssignment = {
      ...(launchId !== undefined ? { launchId } : {}),
      ...(clientAttemptId !== undefined ? { clientAttemptId } : {}),
      path: patch.path,
      ...(conversationId !== undefined ? { conversationId } : {}),
      panePid: patch.panePid,
      state: patch.state,
      error: patch.error,
      at: patch.at,
      ...(previous?.startedAt ? { startedAt: previous.startedAt } : {}),
      ...(patch.accountId !== undefined ? { accountId: patch.accountId } : {}),
      ...(patch.engine !== undefined ? { engine: patch.engine } : {}),
    };
    if (index >= 0) {
      next = [...next.slice(0, index), merged, ...next.slice(index + 1)];
    } else {
      next = [...next, merged];
    }
  }
  return next;
}

export function applyAssignmentPatches(
  existing: BoardTask[],
  id: string,
  patches: AssignmentPatch[],
  now = isoNow(),
): TaskCommandResult {
  const index = existing.findIndex((task) => task.id === id);
  if (index < 0) return { ok: false, error: "task not found", status: 404 };
  const task = existing[index]!;
  const assignments = mergeAssignments(task.assignments, patches);
  const hasOwner = assignments.some(
    (assignment) => assignment.state === "delivered" || assignment.state === "spawning" || assignment.state === "handoff" || assignment.state === "linked",
  );
  let status = task.status;
  if (status === "inbox" || status === "assigned") {
    status = hasOwner ? "assigned" : "inbox";
  }
  const updated: BoardTask = {
    ...task,
    status,
    assignments,
    updatedAt: now,
  };
  const tasks = existing.slice();
  tasks[index] = updated;
  return { ok: true, tasks, task: updated };
}
