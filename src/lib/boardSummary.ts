import type { Flow } from "./flows/types";
import type { FilesWorkLinks } from "./forge/workLinks";
import type { Pipeline, PipelineStageAttempt, PipelineStageReport, StageVerdict } from "./pipelines/types";
import type { PrototypeReviewNotice } from "./prototypeReview/types";
import { setFingerprint } from "./fingerprint";
import { DONE_TASK_BOARD_RETENTION_MS } from "./tasks/boardVisibility";
import { withTaskCompletion } from "./tasks/completion";
import { admissionKeys, isSeatConversation, seatAssignment, seatOnlyTask, type SeatRefs } from "./tasks/groupHide";
import type { BoardTask, TaskAssignment } from "./tasks/types";
import type { BoardWindow, FileEntry } from "./types";

/**
 * The operator summary as the board draws it (docs/design/board-cold-load-summary.md).
 *
 * `GET /api/files?view=summary` carries the tasks the board can draw and the
 * lanes those tasks reference, in their own record types. Fields no closed card
 * reads are absent, long free text is clipped at {@link BOARD_TEXT_CLIP}, and
 * every record that lost something says so in `omitted`. An opened card reads
 * its full task (`/api/tasks?id=`) and lane (`GET /api/pipelines/:id`); older
 * finished tasks page into the hidden tray. The full catalog (no `view`) and
 * every stored record are unchanged: this only builds new objects.
 */

/** The needs-you queue's own largest cap (`needsYouProjection.ts`): a row it
    clips again at 600, 400, 160 or 140 comes out identical. */
export const BOARD_TEXT_CLIP = 600;
/** The retention start moves in steps of this size. */
export const RETAINED_AT_STEP_MS = 60 * 60 * 1000;

/** Same definition as the needs-you queue's clip. */
export function clipText(value: string, cap = BOARD_TEXT_CLIP): string {
  return value.length > cap ? value.slice(0, cap - 1) + "…" : value;
}
const clipNullable = (value: string | null | undefined): string | null | undefined =>
  typeof value === "string" ? clipText(value) : value;

export interface BoardSummaryInput {
  /** Build time, epoch ms. */
  now: number;
  files: readonly FileEntry[];
  tasks: readonly BoardTask[];
  flows: readonly Flow[];
  pipelines: readonly Pipeline[];
  /** The value `GET /api/pipelines/:id` answers as `revision` for this lane. */
  revisionOf?: (pipelineId: string) => string | undefined;
  launchRoutes?: Record<string, string>;
  conversationAliases?: Record<string, string>;
  /** Every conversation any project's seat names; null when unreadable. */
  seat?: SeatRefs | null;
  /** Prototype review notices and seat decisions: the tasks they name stay. */
  notices?: readonly Pick<PrototypeReviewNotice, "taskId">[];
  workLinks?: FilesWorkLinks;
}

export interface BoardSummary {
  flows: Flow[];
  pipelines: Pipeline[];
  tasks: BoardTask[];
  launchRoutes: Record<string, string>;
  workLinks?: FilesWorkLinks;
  boardWindow: BoardWindow;
}

const TERMINAL_LANE = new Set<Pipeline["state"]>(["completed", "closed"]);

const parseMs = (stamp: string | null | undefined): number => (stamp ? Date.parse(stamp) : Number.NaN);

/** When a conversation asked for a decision, if it is asking now (`groupHide.ts`). */
function decisionAskedAt(file: Pick<FileEntry, "pendingQuestion" | "waitingInput">): number {
  const asked = parseMs(file.pendingQuestion?.askedAt);
  const waiting = typeof file.waitingInput?.since === "number" ? file.waitingInput.since * 1000 : Number.NaN;
  return Math.max(Number.isNaN(asked) ? Number.NEGATIVE_INFINITY : asked, Number.isNaN(waiting) ? Number.NEGATIVE_INFINITY : waiting);
}

function laneTaskIds(pipeline: Pipeline): string[] {
  return [...pipeline.taskIds ?? [], ...pipeline.finishesTaskIds ?? [], ...pipeline.creationIntent?.taskId ? [pipeline.creationIntent.taskId] : []];
}

/** A non-failed admission the completion snapshot does not name: the board
    resurfaces the expired task for it (`groupHide.ts`). */
function unadmitted(assignment: TaskAssignment, known: ReadonlySet<string> | null): boolean {
  if (!known || assignment.state === "failed") return false;
  const keys = admissionKeys(assignment);
  return keys.length > 0 && !keys.some(key => known.has(key));
}

interface Lookup {
  paths: ReadonlySet<string>;
  ids: ReadonlySet<string>;
  canonical: (id: string) => string;
  routes: Readonly<Record<string, string>>;
  /** Launch ids, conversation ids and paths of the carried lanes' attempts and
      of the review flows: a row naming one links that work to the task on the
      board (`taskWorkflowModel.ts` `matchKeys`). */
  workKeys?: ReadonlySet<string>;
}

const namesWork = (row: TaskAssignment, keys: ReadonlySet<string> | undefined) =>
  Boolean(keys && [row.launchId, row.conversationId, row.path].some(key => key && keys.has(key)));

function assignmentResolves(assignment: TaskAssignment, lookup: Lookup): boolean {
  if (assignment.conversationId && lookup.ids.has(lookup.canonical(assignment.conversationId))) return true;
  if (assignment.path && (lookup.paths.has(assignment.path) || Object.hasOwn(lookup.routes, assignment.path))) return true;
  if (assignment.launchId) {
    const spawn = `spawn:${assignment.launchId}`;
    if (lookup.paths.has(spawn) || Object.hasOwn(lookup.routes, spawn)) return true;
  }
  return false;
}

const signature = (assignment: TaskAssignment) =>
  `${assignment.state}|${Boolean(assignment.path)}|${Boolean(assignment.path?.startsWith("spawn:"))}|${Boolean(assignment.conversationId)}`;

/** What the card model counts a row as when it resolves to no loaded
    transcript (`kanbanModel.ts` `referenceIdentity`). */
const rowIdentity = (row: Pick<TaskAssignment, "conversationId" | "path">): string | null => row.conversationId ?? row.path ?? null;

/** A row the card counts as a recorded conversation when it is not loaded:
    it names a transcript or a minted conversation. Every other row (a launch
    that never minted one) feeds the card's unstarted launches and is kept. */
const recordable = (row: TaskAssignment) => Boolean(row.conversationId || (row.path && !row.path.startsWith("spawn:")));

/**
 * The assignment rows a carried task keeps: every row that resolves into the
 * feed or a carried launch route, every row that is not plain membership, the
 * newest row, the first row of each predicate signature, every unadmitted row
 * of a done task, every row naming a seat conversation, and every row the card
 * would not count as a recorded conversation. Board predicates over the kept
 * rows give the same answers as over all of them; the conversations the
 * removed rows add to a card's count travel as `omitted.recorded`.
 */
export function pruneAssignments(task: BoardTask, lookup: Lookup, seat: SeatRefs | null | undefined): TaskAssignment[] {
  const rows = task.assignments ?? [];
  if (rows.length <= 1) return rows;
  const known = task.status === "done" && Array.isArray(task.doneAdmissions) ? new Set(task.doneAdmissions) : null;
  const hidden = task.groupHidden?.admitted ? new Set(task.groupHidden.admitted) : null;
  let newestLive = -1;
  let liveAt = Number.NEGATIVE_INFINITY;
  const ordinary = rows.findIndex(row => row.state !== "failed" && !isSeatConversation(seat, row));
  let newest = -1;
  let newestAt = Number.NEGATIVE_INFINITY;
  rows.forEach((row, index) => {
    const at = parseMs(row.at);
    if (row.state !== "failed" && (newestLive < 0 || at > liveAt)) {
      newestLive = index;
      if (Number.isFinite(at)) liveAt = at;
    }
    if (newest < 0 || at > newestAt) { newest = index; newestAt = Number.isNaN(at) ? newestAt : at; }
  });
  const seatRow = seat ? seatAssignment(rows, seat) : null;
  const signatures = new Set<string>();
  return rows.filter((row, index) => {
    const first = !signatures.has(signature(row));
    signatures.add(signature(row));
    return first || index === newest || index === newestLive || index === ordinary || unadmitted(row, hidden) || row.state !== "linked" || row === seatRow || !recordable(row)
      || isSeatConversation(seat, row) || unadmitted(row, known) || assignmentResolves(row, lookup)
      || namesWork(row, lookup.workKeys);
  });
}

/**
 * How many conversations the removed rows add to the card's count: their
 * distinct identities, less those a kept row or one of the task's lane
 * attempts already names. A removed row resolves to nothing on the board, so
 * the card model would count each such identity once as not loaded.
 */
export function recordedOnlyIn(removed: readonly TaskAssignment[], kept: readonly TaskAssignment[], attempts: ReadonlySet<string>): number {
  const seen = new Set<string>();
  for (const row of kept) { const identity = rowIdentity(row); if (identity) seen.add(identity); }
  let count = 0;
  for (const row of removed) {
    const identity = rowIdentity(row);
    if (!identity || seen.has(identity) || attempts.has(identity)) continue;
    seen.add(identity);
    count += 1;
  }
  return count;
}

function verdictSkeleton(verdict: StageVerdict): StageVerdict {
  return {
    ...verdict,
    ...(verdict.findings ? { findings: verdict.findings.map(() => "") } : {}),
    ...(verdict.rankedFindings ? { rankedFindings: verdict.rankedFindings.map(finding => ({ ...finding, text: "" })) } : {}),
    ...(typeof verdict.blockedReason === "string" ? { blockedReason: "" } : {}),
  } as StageVerdict;
}

function verdictClipped(verdict: StageVerdict): StageVerdict {
  return {
    ...verdict,
    ...(verdict.findings ? { findings: verdict.findings.map(finding => clipText(finding)) } : {}),
    ...(verdict.rankedFindings ? { rankedFindings: verdict.rankedFindings.map(finding => ({ ...finding, text: clipText(finding.text) })) } : {}),
    ...(typeof verdict.blockedReason === "string" ? { blockedReason: clipText(verdict.blockedReason) } : {}),
  } as StageVerdict;
}

function reportFor(report: PipelineStageReport, latest: boolean, asksDecision: boolean): PipelineStageReport {
  const { taskSummary: _taskSummary, excludedRecordedChecks: _excluded, ...kept } = report;
  if (!latest) return { ...kept, verdict: verdictSkeleton(report.verdict), summary: null };
  return {
    ...kept,
    verdict: verdictClipped(report.verdict),
    summary: asksDecision || report.summary === null ? report.summary : clipText(report.summary),
  };
}

function attemptSkeleton(attempt: PipelineStageAttempt, latest: boolean): PipelineStageAttempt {
  /* The bodies no browser reader uses. Every other attempt field is small
     state that the chips, chronology and stage rows read, and stays. */
  const {
    accounting: _accounting, publicationRepair: _repair, input: _input, output: _output,
    report, verdict, definition, error, effectiveRole, ...kept
  } = attempt;
  const projectedReport = report ? reportFor(report, latest, attempt.state === "needs_decision") : report;
  return {
    ...kept,
    input: null,
    output: null,
    error: clipNullable(error) ?? null,
    ...(effectiveRole ? { effectiveRole: { ...effectiveRole, promptScaffold: null } } : { effectiveRole }),
    ...(definition === undefined ? {} : { definition: definition === null ? null : {
      ...(definition.runtime !== undefined ? { runtime: definition.runtime } : {}),
      ...(definition.role !== undefined ? { role: definition.role } : {}),
    } as typeof definition }),
    ...(report !== undefined ? { report: projectedReport } : {}),
    /* Kept beside the report's copy: the graph, the stage line and the seat
       agenda read `attempt.verdict` itself. */
    verdict: verdict ? (latest ? verdictClipped(verdict) : verdictSkeleton(verdict)) : verdict,
  } as PipelineStageAttempt;
}

/** A lane as the board reads it: the attempt skeletons, the latest report per
    stage, stage prompts while the lane can still take an edit. */
export function laneSummary(pipeline: Pipeline, boardRevision?: string): Pipeline {
  const {
    spec, publicationRecovery: _recovery, terminalReap: _reap, creationRequest: _creation,
    graphEdits, decisionAnswers, stageReports, delivery, ...kept
  } = pipeline;
  /* A completed lane takes no edit. Every other lane keeps its stage prompts
     and its pinned specification, which the prompt editor and its preview
     render (`StagePlaceholderPane`, `StageDraft`). */
  const terminal = pipeline.state === "completed";
  const latestReports = new Map<string, NonNullable<Pipeline["stageReports"]>[number]>();
  /* Each stage's newest entry, placed where that entry sits in the journal:
     a retry's later report must stay behind an interleaved stage's report. */
  for (const entry of stageReports ?? []) {
    latestReports.delete(entry.stageId);
    latestReports.set(entry.stageId, entry);
  }
  const projectedDelivery = delivery ? (() => {
    const { journal: _journal, operation, ...rest } = delivery;
    return {
      ...rest,
      journal: [],
      /* The stored record has no phase or kind: its identity and state are
         what a board row can show; the result and executor load with the lane. */
      ...(operation ? { operation: { id: operation.id, epoch: operation.epoch, sha: operation.sha, state: operation.state } } : {}),
    } as typeof delivery;
  })() : delivery;
  return {
    ...kept,
    cursor: pipeline.cursor ? { ...pipeline.cursor, input: null } : null,
    stages: pipeline.stages.map(stage => ({
      ...stage,
      ...(terminal ? { prompt: "" } : {}),
      ...(stage.effectiveRole ? { effectiveRole: { ...stage.effectiveRole, promptScaffold: null } } : {}),
    })),
    runs: pipeline.runs.map(run => {
      const lastIndex = run.attempts.length - 1;
      const operational = run.attempts.findLastIndex(attempt => !attempt.historical);
      return { ...run, attempts: run.attempts.map((attempt, index) => attemptSkeleton(attempt, index === lastIndex || index === operational)) };
    }),
    ...(graphEdits?.length ? { graphEdits: [graphEdits.at(-1)!] } : {}),
    ...(decisionAnswers ? { decisionAnswers: decisionAnswers.map(answer => ({ ...answer, question: clipText(answer.question), answer: clipText(answer.answer) })) } : {}),
    ...(stageReports ? { stageReports: [...latestReports.values()].map(entry => ({ ...entry, summary: clipNullable(entry.summary) ?? null })) } : {}),
    ...(projectedDelivery !== undefined ? { delivery: projectedDelivery } : {}),
    ...(spec !== undefined && !terminal ? { spec } : {}),
    ...(boardRevision ? { boardRevision } : {}),
    omitted: { texts: true },
  } as Pipeline;
}

/** The flows and lanes of a board summary that carries every given lane:
    what a fixture or test that builds its own board body uses. */
export function boardSummaryLanes(flows: readonly Flow[], pipelines: readonly Pipeline[]): { flows: Flow[]; pipelines: Pipeline[] } {
  return { flows: flows.map(({ spec: _spec, ...flow }) => flow as Flow), pipelines: pipelines.map(pipeline => laneSummary(pipeline)) };
}

/** A carried task's card fields. `revision` is the stored value, so every
    PATCH fence holds on the projected row. */
export function taskSummaryRow(task: BoardTask, lookup: Lookup, seat: SeatRefs | null | undefined, attempts: ReadonlySet<string> = new Set()): BoardTask {
  const {
    details, sync: _sync, accounting: _accounting, proactive: _proactive, prototypeReviewEvictions: _evictions,
    assignments, doneAdmissions, note, summary, ...kept
  } = task;
  const pruned = pruneAssignments(task, lookup, seat);
  const keys = new Set(pruned.flatMap(row => admissionKeys(row)));
  const removed = (assignments?.length ?? 0) - pruned.length;
  const retained = new Set(pruned);
  const positions: number[] = [];
  const recorded = removed > 0 ? recordedOnlyIn((assignments ?? []).filter((row, index) => {
    if (!retained.has(row)) return true;
    positions.push(index);
    return false;
  }), pruned, attempts) : 0;
  const clipped = Boolean((note && note.text.length > BOARD_TEXT_CLIP) || (summary && summary.text.length > BOARD_TEXT_CLIP));
  const omitted = {
    ...(details ? { details: true as const } : {}),
    ...(removed > 0 ? { assignments: removed, positions } : {}),
    ...(recorded > 0 ? { recorded } : {}),
    ...(clipped ? { texts: true as const } : {}),
  };
  return {
    ...kept,
    assignments: pruned,
    ...(doneAdmissions !== undefined ? { doneAdmissions: removed > 0 ? doneAdmissions.filter(key => keys.has(key)) : doneAdmissions } : {}),
    ...(note ? { note: { ...note, text: clipText(note.text) } } : {}),
    ...(summary ? { summary: { ...summary, text: clipText(summary.text) } } : {}),
    ...(Object.keys(omitted).length ? { omitted } : {}),
  };
}

/**
 * Which tasks the board can draw until the next revision (design §"Which tasks
 * it carries"). Rules 1–4 decide a base set; lanes follow; rules 5 and 6 add
 * the tasks the carried lanes, holds and notices name, once.
 */
export function boardSummary(input: BoardSummaryInput): BoardSummary {
  /* Floored to the hour: an unchanged store must give an unchanged body, or
     every rebuild would mint a new ETag and no poll could answer 304. An
     earlier start carries more finished tasks, never fewer, so the summary
     still holds everything the board can draw. */
  const retainedAt = Math.floor((input.now - DONE_TASK_BOARD_RETENTION_MS) / RETAINED_AT_STEP_MS) * RETAINED_AT_STEP_MS;
  const aliases = input.conversationAliases ?? {};
  const canonical = (id: string) => aliases[id] ?? id;
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const file of input.files) {
    paths.add(file.path);
    if (file.conversationId) ids.add(canonical(file.conversationId));
  }
  /* A route resolves only when its canonical target is a conversation the
     feed carries (`resolveLaunchRoute`); the rest cannot reach a card. */
  const launchRoutes = Object.fromEntries(Object.entries(input.launchRoutes ?? {}).filter(([, target]) => ids.has(canonical(target))));
  // A visible descendant still belongs to the task that owns its parent.
  for (const file of input.files) {
    const parent = file.durableLineage?.parentConversationId;
    if (parent) ids.add(canonical(parent));
  }
  const lookup: Lookup = { paths, ids, canonical, routes: launchRoutes };
  const seat = input.seat ?? null;

  /* Conversations that asked for a decision, with when, for resurfacing. */
  const asking = new Map<string, number>();
  for (const file of input.files) {
    const at = decisionAskedAt(file);
    if (at === Number.NEGATIVE_INFINITY) continue;
    asking.set(file.path, at);
    if (file.conversationId) asking.set(canonical(file.conversationId), Math.max(at, asking.get(canonical(file.conversationId)) ?? at));
    const parent = file.durableLineage?.parentConversationId;
    if (parent) asking.set(`child:${canonical(parent)}`, Math.max(at, asking.get(`child:${canonical(parent)}`) ?? at));
  }
  const lanesByTask = new Map<string, Pipeline[]>();
  for (const pipeline of input.pipelines) {
    for (const id of laneTaskIds(pipeline)) lanesByTask.set(id, [...lanesByTask.get(id) ?? [], pipeline]);
  }
  const askedAfter = (task: BoardTask, since: number): boolean => {
    const refs: string[] = [];
    for (const row of task.assignments ?? []) {
      if (row.path) refs.push(row.path);
      if (row.conversationId) refs.push(canonical(row.conversationId));
    }
    for (const lane of lanesByTask.get(task.id) ?? []) for (const run of lane.runs) for (const attempt of run.attempts) {
      if (attempt.agentPath) refs.push(attempt.agentPath);
      if (attempt.conversationId) refs.push(canonical(attempt.conversationId));
    }
    return refs.some(ref => (asking.get(ref) ?? Number.NEGATIVE_INFINITY) > since || (asking.get(`child:${ref}`) ?? Number.NEGATIVE_INFINITY) > since);
  };

  const carried = new Set<string>();
  for (const task of input.tasks) {
    if (task.status !== "done") { carried.add(task.id); continue; }
    const completed = withTaskCompletion(task);
    const doneAt = parseMs(completed.doneAt ?? completed.updatedAt);
    if (!(doneAt < retainedAt)) { carried.add(task.id); continue; }
    const expires = doneAt + DONE_TASK_BOARD_RETENTION_MS;
    const known = Array.isArray(completed.doneAdmissions) ? new Set(completed.doneAdmissions) : null;
    if ((task.assignments ?? []).some(row => unadmitted(row, known) || assignmentResolves(row, lookup)) || askedAfter(task, expires)) { carried.add(task.id); continue; }
    if (seat && (seatAssignment(task.assignments ?? [], seat) || seatOnlyTask(task, seat, input.pipelines))) carried.add(task.id);
  }

  // Every scan-visible lane has a Completed list entry or a restore target.
  // Retain its compact history even when the task itself pages in later.
  const added = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (id && !carried.has(id)) { carried.add(id); added.add(id); }
  };
  for (const pipeline of input.pipelines) {
    if (!TERMINAL_LANE.has(pipeline.state) || pipeline.restored || pipeline.unconfirmedHosts?.length
      || pipeline.merge?.state === "blocked" || pipeline.attentionRoute
      || pipeline.runs.some(run => run.attempts.some(attempt =>
        (attempt.agentPath && paths.has(attempt.agentPath)) || (attempt.conversationId && ids.has(canonical(attempt.conversationId)))))) {
      for (const id of laneTaskIds(pipeline)) add(id);
    }
  }
  for (const task of input.tasks) {
    if (!carried.has(task.id) || added.has(task.id)) continue;
    if (task.hold?.kind === "task") add(task.hold.ref);
    for (const step of task.steps ?? []) if (step.hold?.kind === "task") add(step.hold.ref);
  }
  for (const notice of input.notices ?? []) add(notice.taskId);
  /* The identities the task's lane attempts give the card, which a removed
     row's conversation would merge into rather than add to. */
  const attemptIdentities = (taskId: string): Set<string> => {
    const out = new Set<string>();
    for (const lane of lanesByTask.get(taskId) ?? []) for (const run of lane.runs) for (const attempt of run.attempts) {
      const identity = attempt.conversationId ?? attempt.agentPath;
      if (identity) out.add(identity);
    }
    return out;
  };
  const workKeys = new Set<string>();
  const addKey = (key: string | null | undefined) => { if (key) workKeys.add(key); };
  for (const pipeline of input.pipelines) {
    for (const run of pipeline.runs) for (const attempt of run.attempts) {
      addKey(attempt.launchId); addKey(attempt.conversationId); addKey(attempt.agentPath);
    }
  }
  for (const flow of input.flows) {
    addKey(flow.implementerConversationId); addKey(flow.implementerPath);
    for (const round of flow.rounds ?? []) { addKey(round.reviewerConversationId); addKey(round.reviewerPath); }
  }
  lookup.workKeys = workKeys;
  /* Each project's omitted tasks by count and by what they are. A browser
     holds some of these records (a paged list, an opened task); the count
     alone cannot tell it that one left and another took its place. */
  const left = new Map<string, { tasks: number; set: ReturnType<typeof setFingerprint> }>();
  const tasks: BoardTask[] = [];
  for (const task of input.tasks) {
    if (carried.has(task.id)) tasks.push(taskSummaryRow(task, lookup, seat, attemptIdentities(task.id)));
    else {
      let entry = left.get(task.project);
      if (!entry) left.set(task.project, entry = { tasks: 0, set: setFingerprint() });
      entry.tasks += 1;
      entry.set.add(JSON.stringify([task.id, (task as { revision?: string }).revision ?? task.updatedAt]));
    }
  }
  const omitted = Object.fromEntries([...left].map(([project, entry]) => [project, { tasks: entry.tasks, set: entry.set.value() }]));
  const pipelines = input.pipelines
    .map(pipeline => laneSummary(pipeline, input.revisionOf?.(pipeline.id)));
  const workLinks = input.workLinks ? {
    pipelines: input.workLinks.pipelines,
    tasks: Object.fromEntries(Object.entries(input.workLinks.tasks).filter(([id]) => carried.has(id))),
  } : undefined;
  return {
    flows: input.flows.map(({ spec: _spec, ...flow }) => flow as Flow),
    pipelines,
    tasks,
    launchRoutes,
    ...(workLinks ? { workLinks } : {}),
    boardWindow: { retainedAt: new Date(retainedAt).toISOString(), textClip: BOARD_TEXT_CLIP, omitted },
  };
}
