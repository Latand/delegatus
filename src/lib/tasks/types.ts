export const TASK_HOLD_KINDS = ["operator", "task", "pr", "issue", "worker", "resource", "limit", "postponed", "external", "unstated"] as const;
/** Bound task-local evicted form identities; callers mark the evidence incomplete after this. */
export const TASK_PROTOTYPE_REVIEW_EVICTION_LIMIT = 128;
export type TaskHoldKind = typeof TASK_HOLD_KINDS[number];
export interface TaskHold {
  kind: TaskHoldKind;
  ref?: string;
  /** One sentence naming what ends the wait, at most 200 characters. */
  note: string;
  since: string;
  until?: string;
  by: "operator" | "agent" | "migration";
  conversationId?: string;
}

/** A small, task-local checklist. `state` is the declared value; the board
    derives live work from `ref` when it names one of this task's pipelines. */
export interface TaskStep {
  id: string;
  text: string;
  state: "done" | "open" | "dropped";
  ref?: string;
  hold?: TaskHold;
}

export type TaskStatus = "inbox" | "assigned" | "blocked" | "done";

/** Agent-maintained estimate; absence means nobody has reported one. */
export interface TaskProgress {
  value: number;
  setAt: string;
  by: import("@/lib/pauseResumeActor").PauseResumeActor;
}

/** Who put a task in its column (docs/design/orchestrator-arrows.md §5):
    written with the status by a writer that names itself, `from` null on a
    create. A status that changes without a named writer loses the record, so
    it never credits an earlier writer with a later move. */
export interface TaskStatusBy {
  actor: import("@/lib/pauseResumeActor").PauseResumeActor;
  from: TaskStatus | null;
  at: string;
}

/** The text of a placeholder task whose admission carried no title at all. */
export const UNTITLED_TASK_TEXT = "Untitled task";

/** How long a task's human `text` may be, server-enforced. */
export const TASK_TEXT_LIMIT = 6000;
/**
 * How long a task's agent-facing `details` may be (#1834), server-enforced.
 *
 * Its own cap, larger than `text` because that is the point of the split: a
 * prompt, a working context or a state dump that used to be pasted into the
 * description now has somewhere to live, while `text` stays a human title and
 * a few sentences. `list_tasks` truncates what it returns, so this cap does not
 * decide how large that answer can get.
 */
export const TASK_DETAILS_LIMIT = 20000;

/** The error a dismissed launch row carries (the card's «launch did not
    start» Dismiss). */
export const LAUNCH_NOT_STARTED_ERROR = "launch did not start (dismissed)";

/** Board membership of a task's band. Absent on a row is `shown`; the value is
    written explicitly so a restore is durable and readable in the state file. */
export type TaskBoardVisibility = "shown" | "hidden";

/** A task's colour label (#1695). The name is what the board says; the hue is
    presentation. Absent is "none", which is also how a label is cleared. */
export const TASK_COLORS = ["coral", "amber", "lime", "teal", "sky", "violet", "pink", "slate"] as const;
export type TaskColor = (typeof TASK_COLORS)[number];

/** How soon a task should be taken, in the order the Inbox draws it. Absent
    on a row is "normal", which is never stored: a task set back to normal
    loses the field, so every task written before priority existed already
    reads as normal. */
export const TASK_PRIORITIES = ["high", "normal", "low"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** A row's priority, "normal" for an absent or unknown value. */
export function taskPriority(task: { priority?: unknown }): TaskPriority {
  return task.priority === "high" || task.priority === "low" ? task.priority : "normal";
}

/** A whole task group taken off the kanban board (#1695), with who took it
    and when. Nothing about the task, its conversations or its pipelines
    changes: the board leaves the group out until something newer than `at`
    needs the operator (`groupHide.ts`). */
export interface TaskGroupHidden {
  at: string;
  by: "operator" | "agent";
  /** Every identifier of the task's live admissions when it was hidden
      (`admissionSnapshot`). A conversation whose identifiers are all absent
      from it joined after the hide. */
  admitted?: string[];
}

/** `linked` records membership only (#1586): the conversation belongs to the
    task, nothing was delivered or handed off. */
export type AssignmentState = "delivered" | "failed" | "spawning" | "handoff" | "linked";

/** Why a task exists when no operator created it (#1586). The key is the
    durable admission identity — a conversation id, a client launch key, or a
    pipeline/flow id — so a replayed admission converges on this task. */
export interface TaskOrigin {
  kind: "conversation" | "launch" | "pipeline" | "flow";
  key: string;
  /** `pending` until an agent's first-action refinement or an operator edit
      gives the placeholder a real title. */
  refinement: "pending" | "titled";
  /** Conversation whose one-shot refinement titled the task, and the text it
      supplied, so a replay of the same refinement is recognised. */
  refinedBy?: string;
  refinedText?: string;
}

export interface TaskAssignment {
  /** Task status before this launch added its membership row. */
  statusBeforeLink?: TaskStatus;
  /** Durable Viewer launch identity used to replay attribution safely. */
  launchId?: string | null;
  /** Client idempotency key paired with launchId. */
  clientAttemptId?: string | null;
  /** Transcript path; null while a codex spawn awaits scanner attribution. */
  path: string | null;
  /** Stable Viewer owner; paths remain native-generation provenance. */
  conversationId?: string | null;
  /** Pane pid a stored task captured at spawn — a rollout attribution handle. */
  panePid: number | null;
  state: AssignmentState;
  /** Last delivery error, shown on the ⚠ edge; null when delivered. */
  error: string | null;
  at: string; // ISO of the last attempt
  /** Account fixed when the agent is first launched; retries keep this owner. */
  accountId?: string | null;
  /** Engine paired with accountId. A Claude account id can equal a Codex id. */
  engine?: "claude" | "codex" | null;
}

/** A cloud stage that started work on this task. It opens no launch, so no
    assignment stands for it (`src/lib/pipelines/cloudTaskStart.ts`). Written in
    the same transaction as the status it moved, and dropped only when that
    submission proved it never started. Local; never crosses. */
export interface TaskCloudStart {
  /** The stage attempt: pipeline id, stage id and attempt number. */
  key: string;
  /** Task status before this start, as an assignment's `statusBeforeLink`. */
  from: TaskStatus;
}

const LIVE_ASSIGNMENT_STATES: ReadonlySet<AssignmentState> = new Set(["delivered", "spawning", "handoff", "linked"]);

/** Whether work holds the task in Assigned: a live assignment or a cloud start.
    Every writer that picks a column from the task's own state asks this. */
export function taskHasOwner(task: Pick<BoardTask, "assignments" | "cloudStarts">): boolean {
  return task.assignments.some((assignment) => LIVE_ASSIGNMENT_STATES.has(assignment.state)) || !!task.cloudStarts?.length;
}

/** Stable assignment identity used when transcript attribution is incomplete or
 * a conversation has moved to a newer path. Matching uses launch id,
 * conversation id, path, and pane pid in that order — the launch id exists from
 * the moment of spawn, so a pathless spawning assignment is always reachable. */
export interface AssignmentRef {
  launchId?: string | null;
  path?: string | null;
  conversationId?: string | null;
  panePid?: number | null;
}

export interface TaskSource {
  path: string;
  ts: string | null;
  text: string;
  fingerprint: string;
  engine: "claude" | "codex";
}

/** Where a task's card lives on the board.
 *  - `pinned`  ⇔ `pos` present; the card is drawn and draggable.
 *  - `unplaced` — no `pos`; created from the panel/mobile, absent from the
 *    board until an explicit place-on-map action pins it (identity unchanged).
 *  - `auto` — reserved for #17's render-derived placement; #8 never writes it.
 *  Legacy rows (a `pos`, no `placement`) load as `pinned`. */
export type TaskPlacement = "pinned" | "unplaced" | "auto";

/** Content-addressed durable image attached to a task at creation time. The
    bytes live at `attachments/tasks/<sha256>.<ext>` under the viewer state dir,
    shared across tasks/drafts; delivery references the path and never deletes it. */
export interface TaskAttachment {
  /** uuid, one per task↔file link. */
  id: string;
  /** Content address of the bytes — identical images upload to one file. */
  sha256: string;
  ext: "png" | "jpg" | "gif" | "webp";
  mime: string;
  bytes: number;
  createdAt: string;
}

/** The field groups a linked board merges as units (M.3). */
export const TASK_SYNC_GROUPS = ["text", "status", "look", "place", "links", "machine", "handover"] as const;
export type TaskSyncGroup = (typeof TASK_SYNC_GROUPS)[number];
export interface TaskSyncStamps {
  s: Partial<Record<TaskSyncGroup, string>>;
  o: string;
}

export interface BoardTask {
  fieldEdits?: import("./fieldEdits").FieldEdits;
  /** Creation declaration and explicit acceptance, local to this installation. */
  accounting?: import("./accounting").TaskAccounting;
  /** Installation-local invention identity. Only atomic admission creates it;
      linked boards never exchange its private sources or execution authority. */
  proactive?: {
    episode: string;
    candidateKey: string;
    sources: string[];
    score: number[];
    scopeHash: string;
    /** Increases on each scope edit, including restoring earlier content. */
    scopeRevision: number;
  };
  /** Local reporter identity; never exchanged with linked installs. */
  findingKey?: string;
  /** Occurrences in this install; a new task after Done starts at one. */
  finding?: { count: number; lastSeenAt: string; previousTaskId?: string };
  /** Task-bound review history; linked boards exchange metadata, never media. */
  prototypeReviews?: import("@/lib/prototypeReview/types").PrototypeReviewRound[];
  /** Compact identities for rounds removed from this task's bounded review history. */
  prototypeReviewEvictions?: Array<{ id: string; project: string; createdAt: string }>;
  /** True when the compact eviction list reached its cap; prefix migration then stays unresolved. */
  prototypeReviewHistoryTruncated?: boolean;
  /** Derived by server reads; never supplied by a task update. */
  prototypeReview?: import("@/lib/prototypeReview/types").PrototypeReviewSummary;
  prototypeReviewReplica?: import("@/lib/prototypeReview/types").PrototypeReviewReplica;
  /** Current situation, replaced by each writer; no thread. */
  note?: TaskNote;
  /** Local; never crosses. */
  summary?: TaskSummary;
  id: string; // crypto.randomUUID(), server-side
  project: string; // FileEntry.project — the board the card lives on
  status: TaskStatus;
  /** The named writer of the current status; absent when nobody named one. Local; never crosses. */
  statusBy?: TaskStatusBy;
  /** Local evidence from the peer's winning schedule status. Its text may
      lose a concurrent edit. A null time means the close was unmarked. */
  linkedScheduleClose?: { statusStamp: string; updatedAt: string; resolvedAt: string | null };
  /** Cloud stages that started work here. Local; never crosses. */
  cloudStarts?: TaskCloudStart[];
  /** Local estimate and trusted attribution; never inferred from status. */
  progress?: TaskProgress;
  hold?: TaskHold;
  /** Up to twenty partial outcomes recorded alongside the task. */
  steps?: TaskStep[];
  /** Entry into done or its latest new admission; cleared on reopen. Legacy
      rows freeze updatedAt on read and persist it on the next store write. */
  doneAt?: string;
  /** Admissions covered by the current done retention window. */
  doneAdmissions?: string[];
  /** Plain text, ≤ 6000 chars (server-enforced). First line acts as the
      title everywhere a compact label is needed. Written for the HUMAN who
      reviews the board: a short title, then a few sentences about the outcome.
      Agent-facing context belongs in `details`. */
  text: string;
  /** Agent-facing context (#1834): the prompt, the working notes, the ids, the
      rules and the state an agent needs and the operator does not. Plain text
      with its own cap ({@link TASK_DETAILS_LIMIT}), persisted and revisioned
      exactly like `text`, and absent on every task nobody wrote it for — no
      task's stored content is migrated into it. The card and the task's opened
      view show it behind one collapsed «Details» row, never as the
      description. */
  details?: string;
  /** Placement state (issue #17 owns `auto`): `pinned` ⇔ a human chose this exact
      spot (`pos` present), and the board's collision pass treats it as law —
      never nudged, even atop a pane. `auto` cards (curator/inbox lattice) also
      carry a `pos` but get collision + obstacle clearance. `unplaced` has no
      `pos` and is absent from the board until placed. */
  placement: TaskPlacement;
  /** Own world position on the board — the card is dragged freely. Absent
      while `placement` is `unplaced`. */
  pos?: { x: number; y: number };
  /** ISO-8601 UTC instant of the optional deadline. */
  dueAt?: string;
  dueHistory?: {
    firstAt: string;
    slips: number;
    last?: { at: string; from: string; to: string; by: "operator" | "agent"; reason?: string; conversationId?: string;
      /** The concrete step the move named (`dueStep.ts`). Never validated on read. */
      step?: import("./dueStep").TaskDueStep };
  };
  /** IANA zone captured when `dueAt` was set/last edited: display and
      re-editing happen in this zone; overdue derives at render from `dueAt`. */
  dueTz?: string;
  /** Durable image attachments carried into every delivery as file paths. */
  attachments?: TaskAttachment[];
  assignments: TaskAssignment[];
  /** User prompt that produced an auto-captured inbox card. */
  source?: TaskSource;
  /** Admission origin of a placeholder task (#1586); absent on operator-created tasks. */
  origin?: TaskOrigin;
  /** Whether an EMPTY band may be drawn for this task. Absent means shown — the
      default for every task the operator or an agent creates. `hidden` is only
      written by an explicit «Remove from board», by a migration or by linked-task admission, and it is a
      preference rather than a claim about membership: a task whose band
      resolves a conversation, a mirror, a container or a draft is drawn
      whatever this says (`boardVisibility`). The task itself is never deleted
      or archived and never leaves the task list. */
  board?: TaskBoardVisibility;
  /** Local linked-arrival/admission default. Never crosses to a linked peer. */
  boardAutoHidden?: true;
  /** A local operator explicitly chose this task's board membership. */
  boardChoice?: true;
  /** Colour label; absent means none. */
  color?: TaskColor;
  /** How soon to take the task; absent means normal, which is never stored.
      Presentation, like `color`: setting it leaves `updatedAt`. */
  priority?: Exclude<TaskPriority, "normal">;
  /** A lucide icon name, kebab-case (#2102); absent means none, and the board
      then draws a suggestion from the title (`taskIconSuggest.ts`) that is
      never stored. Written only through `readTaskIconInput`. */
  icon?: string;
  /** PRs and issues attached to the task by hand (#2059). The card adds the
      links of every pipeline the task carries at read time. */
  workLinks?: import("@/lib/forge/workLinks").StoredWorkLink[];
  /** Set while the task's group is hidden from the kanban board. Unlike
      `board`, it holds whatever the group contains. */
  groupHidden?: TaskGroupHidden;
  /** Linked boards (docs/design/linked-installs.md M.3, M.4): the `installId`
      of the machine that runs the task. Absent means this machine. */
  machine?: string;
  /** Owner's positive signal on a linked blocked task. No hold details travel. */
  operatorWait?: true;
  /** Read projection for the UI, including tasks stamped with this install's id. */
  runsHere?: boolean;
  /** One last-write-wins stamp per field group and `o`, the 8-hex prefix of
      the install whose copy equals this row. Only on tasks that were ever in
      a linked project. */
  sync?: TaskSyncStamps;
  /** A request that the owner move the task to `to` (M.4). */
  handover?: { to: string };
  /** Set only by an explicit write (the task routes, the MCP tools, a peer's
      winning text). A row without it is private: its text crosses as
      {@link UNTITLED_TASK_TEXT}. Local; never crosses. */
  chosen?: true;
  createdAt: string;
  updatedAt: string; // bumped by every PATCH
  /** Set only on a board summary row: what the projection left out. The full
      record comes from `/api/tasks?id=`. Never stored. */
  omitted?: {
    details?: true;
    /** Assignment rows left out. */
    assignments?: number;
    /** Positions before pruning. Reconciliation preserves order and appends handoffs. */
    positions?: number[];
    /** Conversations those rows add to the card's count, none of them loaded. */
    recorded?: number;
    /** `note` or `summary` text was clipped. */
    texts?: true;
  };
}

export const TASK_NOTE_LIMIT = 280;
export type TaskNoteAuthor =
  | { kind: "operator" }
  // Engine fallback omits conversationId; an orchestrator tool write retains it.
  | { kind: "orchestrator"; conversationId?: string | null }
  | { kind: "agent"; conversationId: string | null };
export interface TaskNote {
  text: string;
  author: TaskNoteAuthor;
  updatedAt: string;
}

export const TASK_SUMMARY_HEADLINE_LIMIT = 120;
export const TASK_SUMMARY_TEXT_LIMIT = 600;
export const TASK_SUMMARY_LEFT_LIMIT = 200;
export interface TaskSummaryContent {
  headline: string;
  text: string;
  left?: string;
}
export type TaskSummaryAuthor = TaskNoteAuthor
  | { kind: "stage"; pipelineId: string; stageId: string; attempt: number; conversationId: string | null };
export interface TaskSummary extends TaskSummaryContent {
  author: TaskSummaryAuthor;
  updatedAt: string;
}
