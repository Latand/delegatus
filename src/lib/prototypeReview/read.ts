import { publicationSides } from "./side";
import { sourceForDigest } from "@/lib/artifact/materialSource";
import { normalizeReplicaSources } from "./replicaSources";
import { nativeAssociationDecisionApproves } from "@/lib/attention/nativeAssociationForm";
import { nativeAssociationCurrent } from "@/lib/attention/nativeCallerSources";
import fs from "node:fs";
import { readExistingPrototypeDismissals, type AttentionDismissalV1 } from "@/lib/attention/dismissals";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import type { BoardTask } from "@/lib/tasks/types";
import { prototypeRoot, storedMediaPath } from "./store";
import { canonicalProject } from "@/lib/projects/aliases";
import { runsElsewhere } from "@/lib/links/linked";
import { firstLineTitle } from "@/lib/tasks/helpers";
import { loadTasksForList } from "@/lib/tasks/store";
import { findSeatRound, loadSeatRounds } from "./seatRounds";
import type { OperatorDecisionView, OperatorDecisionsRead, PrototypeDecision, PrototypeDecisionAuthor, PrototypeReviewNotice, PrototypeReviewRead, PrototypeMediaView, PrototypeReviewRound, PrototypeReviewSummary, PrototypeRoundRead, PrototypeRoundView } from "./types";
import { formTimerView } from "./formDeadlines";
import { legatusTimerSwitchOn, localLegatusSeat } from "./legatusSwitch";
import { currentPrototypeSummary, prototypeDeliveryPhase, prototypeReviewSummary, prototypeRoundMetadata, prototypeRoundsSuperseded, prototypeWaitsOnOperator, seatRoundNotice } from "./model";
export { prototypeReviewSummary, prototypeReviewNotices } from "./model";
export function resolvedPrototypeSummary(task: BoardTask, index: ReadonlyMap<string, AttentionDismissalV1> = prototypeDismissals(), now = Date.now()): PrototypeReviewSummary | undefined {
  const { prototypeReviews, prototypeReviewReplica } = task;
  const summary = currentPrototypeSummary(prototypeReviewSummary(prototypeReviews ?? []) ?? prototypeReviewReplica?.summary ?? task.prototypeReview);
  if (!summary) return undefined;
  const record = summary.waitingReviewId ? index.get(`prototype:${summary.waitingReviewId}`) : undefined;
  const { waitingDismissal: _held, ...current } = summary;
  /* Only this installation drives a decision's delivery, so only its own rounds say how it goes. */
  const held = prototypeReviews?.at(-1)?.decision;
  return { ...current, ...(runsElsewhere(task) ? { elsewhere: true as const } : {}), ...(current.decision && held ? { decision: { ...current.decision, phase: prototypeDeliveryPhase(held.delivery, now) } } : {}),
    ...(prototypeReviews ? { undelivered: prototypeReviews.filter(round => round.decision && !index.has(`prototype:${round.id}`) && prototypeDeliveryPhase(round.decision.delivery, now) === "attention").map(round => ({ reviewId: round.id, title: round.title, at: round.decision!.at })) } : {}),
    ...(record?.kind === "prototype" && record.taskId === task.id ? { waitingDismissal: { at: record.at, by: record.by } } : {}) };
}

export function withPrototypeReviewSummaries<T extends BoardTask>(tasks: readonly T[], index: ReadonlyMap<string, AttentionDismissalV1> = prototypeDismissals(), now = Date.now()): Array<Omit<T, "prototypeReviews" | "prototypeReviewReplica" | "prototypeReviewEvictions" | "prototypeReviewHistoryTruncated"> & { prototypeReview?: PrototypeReviewSummary }> {
  return tasks.map(({ prototypeReviews, prototypeReviewReplica, prototypeReviewEvictions: _evictions,
    prototypeReviewHistoryTruncated: _historyTruncated, ...task }) => {
    const prototypeReview = resolvedPrototypeSummary({ ...task, prototypeReviews, prototypeReviewReplica }, index, now);
    return prototypeReview ? { ...task, prototypeReview } : task;
  });
}
/** What a caller that names itself with a capability gets on a shared board
    read: the task, and nothing of its review. The board has no project fence,
    so an agent reads a review only through the project-scoped review tool. */
export function withoutPrototypeReviews<T extends BoardTask>(tasks: readonly T[]): Array<Omit<T, "prototypeReviews" | "prototypeReviewReplica" | "prototypeReview" | "prototypeReviewEvictions" | "prototypeReviewHistoryTruncated">> {
  return tasks.map(held => {
    const task = { ...held };
    delete task.materialPictures; delete task.prototypeReviews; delete task.prototypeReviewReplica; delete task.prototypeReview;
    delete task.prototypeReviewEvictions; delete task.prototypeReviewHistoryTruncated;
    return task;
  });
}
/** The one shape a task takes in an HTTP answer, whichever route answers:
    the review's summary for the operator's interface, and nothing of the
    review for a caller that presents a capability. A route that hands back a
    task after a write passes it through here, so no acknowledgement carries
    the rounds, the comment or the message sent to the orchestrator. */
export function taskForResponse<T extends BoardTask>(request: { headers: Headers }, task: T): BoardTask {
  return request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) ? withoutPrototypeReviews([task])[0]! : withPrototypeReviewSummaries([task])[0]!;
}
/** A round a later decision retired names that decision's round; it stays in
    the history and can still be decided, but nothing waits on it. */
function withSuperseded(rounds: PrototypeRoundView[], taskId: string | null, index = prototypeDismissals()): PrototypeRoundRead[] {
  const superseded = taskId === null ? new Map<string, string>() : prototypeRoundsSuperseded(rounds);
  return rounds.map(round => {
    const record = index.get(`prototype:${round.id}`);
    return { ...round, ...(superseded.has(round.id) ? { supersededBy: superseded.get(round.id)! } : {}),
      ...(record?.taskId === taskId ? { hidden: { at: record.at, by: record.by } } : {}) };
  });
}
/** Expose only the selected round through the existing public media and decision projection. */
export function readFormRound(round: PrototypeReviewRound, mediaUrl?: (id: string, kind: "image" | "video") => string) {
  return { taskId: round.taskId, rounds: localRoundViews([round], round.taskId, mediaUrl), waitingReviewId: round.decision ? null : round.id };
}

/** Replays keep the original form and decision. The live read owns availability
 * and URLs, including whether this invocation is using native media grants. */
export function refreshFormReceiptMedia(saved: PrototypeRoundRead[], current: PrototypeRoundRead[]): PrototypeRoundRead[] {
  const live = current[0];
  return saved.map(round => {
    const refresh = (item: PrototypeMediaView, candidate?: PrototypeMediaView) => {
      const match = candidate?.id === item.id && candidate.mime === item.mime && candidate.bytes === item.bytes
        ? candidate : undefined;
      // Equal content can occur on both sides with different provenance.
      const { source: stored, captureId: savedId, ...rest } = item;
      const source = sourceForDigest(stored, item.id);
      const confirmed = source?.kind === "checkout" && savedId && match && savedId === match.captureId
        && match.source?.kind === "checkout" && source.revision === match.source.revision
        && source.branch === match.source.branch && source.lane === match.source.lane && source.tree === match.source.tree;
      return { ...rest, ...(confirmed ? { source, captureId: savedId } : source && source.kind !== "checkout" ? { source } : {}),
        available: match?.available ?? false, url: match?.url ?? null };
    };
    return { ...round, variants: round.variants.map((variant, index) => {
      const found = round.id === live?.id && round.project === live.project ? live.variants[index] : undefined;
      const active = found?.number === variant.number ? found : undefined;
      return { ...variant,
        frames: variant.frames.map((frame, i) => ({ ...frame, image: refresh(frame.image, active?.frames[i]?.image),
          ...(frame.original ? { original: refresh(frame.original, active?.frames[i]?.original) } : {}) })),
        videos: variant.videos.map((video, i) => ({ ...video, media: refresh(video.media, active?.videos[i]?.media) })),
      };
    }) };
  });
}

export function readPrototypeReviews(task: BoardTask, index = prototypeDismissals()): PrototypeReviewRead {
  if (!task.prototypeReviews?.length && task.prototypeReviewReplica) {
    const summary = withPrototypeReviewSummaries([task], index)[0]!.prototypeReview!;
    const { rounds } = normalizeReplicaSources(task.prototypeReviewReplica);
    // Peer metadata has no independent local witness, even on a v9 link.
    for (const round of rounds) for (const variant of round.variants) {
      for (const item of [...variant.frames.flatMap(frame => [frame.image, frame.original]), ...variant.videos.map(video => video.media)]) {
        if (item?.source?.kind === "checkout") delete item.source;
        if (item) delete item.captureId;
      }
    }
    return { taskId: task.id, rounds: withSuperseded(rounds, task.id, index), summary,
      ...(task.prototypeReviewReplica.historyTruncated ? { historyTruncated: true } : {}),
      waitingReviewId: summary.waitingDismissal ? null : summary.waitingReviewId, unavailable: "another-installation" };
  }
  const rounds = localRoundViews(task.prototypeReviews ?? [], task.id);
  const summary = withPrototypeReviewSummaries([task], index)[0]!.prototypeReview;
  return { taskId: task.id, rounds: withSuperseded(rounds, task.id, index), summary, waitingReviewId: summary?.waitingDismissal ? null : summary?.waitingReviewId ?? null };
}

/** Rounds stored here, with the URLs their copies answer at. A seat's round
    has no task: its pictures answer by round alone, and its videos are not
    served (docs/design/operator-decision-forms.md, Deferred). */
export function localRoundViews(stored: readonly PrototypeReviewRound[], taskId: string | null, mediaUrl?: (id: string, kind: "image" | "video") => string): PrototypeRoundRead[] {
  // The media route's own test: a regular file at its place under the resolved root.
  let realRoot: string | null = null;
  try { realRoot = fs.realpathSync(prototypeRoot()); } catch { /* No copy was ever stored here. */ }
  const held = (roundId: string, media: PrototypeMediaView) => {
    if (!realRoot) return false;
    try {
      const place = storedMediaPath(realRoot,roundId,media);
      return fs.realpathSync(place) === place && fs.lstatSync(place).isFile();
    } catch { return false; /* Copy is absent on linked installations and after retention. */ }
  };
  const now = Date.now();
  return stored.map(round => {
    const sides = publicationSides(round);
    const metadata = prototypeRoundMetadata(round, item => {
      const { source, captureId } = sides.get(item) ?? {};
      return captureId ? { source, captureId } : source ? { source } : {};
    });
    const publicRound = metadata.decision && round.decision
      ? { ...metadata, decision: { ...metadata.decision, author: decisionAuthor(round.decision.decidedBy), decidedBy: { kind: round.decision.decidedBy?.kind ?? "operator" },
        delivery: { ...metadata.decision.delivery, phase: prototypeDeliveryPhase(round.decision.delivery, now), ...(round.decision.delivery.settlement ? { settlement: round.decision.delivery.settlement } : {}), ...(round.decision.delivery.acknowledgement ? { acknowledgement: round.decision.delivery.acknowledgement } : {}) } } } : metadata;
    const mediaView = (media: PrototypeMediaView) => {
      const image = media.mime.startsWith("image/");
      const available = !round.mediaRemovedAt && (image || taskId !== null) && held(round.id,media);
      const url = !available ? null : mediaUrl ? mediaUrl(media.id, image ? "image" : "video") : image
        ? `/api/image?${taskId === null ? "" : `taskId=${encodeURIComponent(taskId)}&`}prototype=${round.id}&media=${media.id}`
        : `/api/tasks/${encodeURIComponent(taskId!)}/prototypes/${round.id}/video/${media.id}`;
      return { ...media, available, url };
    };
    return { ...publicRound, variants: publicRound.variants.map(v => ({ ...v, frames: v.frames.map(({ image,original,...frame }) => ({ ...frame, image: mediaView(image), ...(original ? { original: mediaView(original) } : {}) })),
      videos: v.videos.map(video => ({ ...video, media: mediaView(video.media) })) })) };
  });
}

/** Who decided, as the column draws it; a record from before authors existed is the operator's. */
export function decisionAuthor(decidedBy: PrototypeDecision["decidedBy"]): PrototypeDecisionAuthor {
  return decidedBy?.kind === "legatus" ? "legatus" : decidedBy?.kind === "agent" ? "seat" : "operator";
}

/** Timer views use the same dismissals as the round list and the selected round. */
function timerEnvironment(index = prototypeDismissals()) {
  const switchOn = legatusTimerSwitchOn();
  return { switchOn, legatus: switchOn && !!localLegatusSeat(),
    hidden: (reviewId: string, taskId: string | null) => index.get(`prototype:${reviewId}`)?.taskId === taskId };
}
function withTimer<T extends PrototypeRoundRead>(view: T, round: PrototypeReviewRound | undefined, task: BoardTask | null,
  environment: ReturnType<typeof timerEnvironment>): T & { timer?: OperatorDecisionView["timer"] } {
  if (!round || round.decision || view.decision) return view;
  const timer = formTimerView(round, task, undefined, environment);
  return timer ? { ...view, timer } : view;
}

/** The seat's own rounds of a project, read as a task's review is read. Every
    unanswered one waits: a seat round answers one question of its own and
    retires no other (docs/design/operator-decision-forms.md §2.2). */
export function readSeatRounds(project: string): PrototypeReviewRead {
  const rounds = withSuperseded(localRoundViews(loadSeatRounds(project), null), null);
  const waiting = rounds.filter(round => !round.decision && !round.hidden);
  return { taskId: null, rounds, waitingReviewId: waiting.at(-1)?.id ?? null };
}

/** Every actionable decision of a project, oldest first: waiting forms and
    saved answers whose delivery needs attention. Rounds another installation owns are
    answered there, and a round the operator hid waits on nobody. */
export function operatorDecisions(project: string, tasks: readonly BoardTask[] = loadTasksForList(), reviewId?: string | null): OperatorDecisionsRead {
  const key = canonicalProject(project);
  /* One dismissal snapshot serves every task and the requested round. */
  const index = prototypeDismissals();
  return {
    project: key,
    decisions: decisionsWhere(candidate => candidate === key, tasks, loadSeatRounds(key), index),
    ...(reviewId ? { round: operatorDecisionRound(key, reviewId, tasks, index) } : {}),
  };
}

/** The project key of the cross-project read (docs/design/legatus/build-plan.md,
    slice 4): every decision of every project the caller may read, each carrying
    its own canonical project. */
export const ALL_DECISIONS_PROJECT = "*";

/** Every actionable decision across projects, oldest first, for the Legatus
    column. `allows` is the caller's workspace reach; a project it refuses is
    left out whole, exactly as the project read refuses it. */
export function operatorDecisionsAcross(allows: (project: string) => boolean, tasks: readonly BoardTask[] = loadTasksForList()): OperatorDecisionsRead {
  return { project: ALL_DECISIONS_PROJECT, decisions: decisionsWhere(allows, tasks, loadSeatRounds(), prototypeDismissals()) };
}

function decisionsWhere(allows: (project: string) => boolean, tasks: readonly BoardTask[], seatRounds: readonly PrototypeReviewRound[],
  index: ReturnType<typeof prototypeDismissals>): OperatorDecisionView[] {
  const environment = timerEnvironment(index);
  const now = Date.now();
  const fromTasks = tasks.filter(task => allows(canonicalProject(task.project)) && !runsElsewhere(task)).flatMap(task => {
    const rounds = task.prototypeReviews ?? [];
    if (!prototypeReviewSummary(rounds)?.waitingReviewId
      && !rounds.some(round => round.decision && prototypeDeliveryPhase(round.decision.delivery, now) === "attention")) return [];
    const read = readPrototypeReviews(task, index);
    const project = canonicalProject(task.project);
    return read.rounds.filter(round => !round.hidden && (round.id === read.waitingReviewId && prototypeWaitsOnOperator(read.summary, task) || round.decision?.delivery.phase === "attention"))
      .map(round => withTimer({ ...round, project, taskTitle: firstLineTitle(task.text) }, rounds.find(held => held.id === round.id), task, environment));
  });
  const visibleSeatRounds = seatRounds.filter(round => {
    if (!allows(canonicalProject(round.project))) return false;
    const activeNativeApproval = isActiveNativeApproval(round);
    return (!index.has(`prototype:${round.id}`) || activeNativeApproval) && (!round.decision
      || prototypeDeliveryPhase(round.decision.delivery, Date.now()) === "attention" || activeNativeApproval);
  });
  const fromSeat = localRoundViews(visibleSeatRounds, null).map((round, i) =>
    withTimer({ ...round, project: canonicalProject(round.project) }, visibleSeatRounds[i], null, environment));
  return [...fromTasks, ...fromSeat].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** One round of a project by its id, open or answered: a seat's own or a task's. */
export function operatorDecisionRound(project: string, reviewId: string, tasks: readonly BoardTask[] = loadTasksForList(), index = prototypeDismissals()): OperatorDecisionView | null {
  const key = canonicalProject(project);
  const seat = loadSeatRounds(key).find(round => round.id === reviewId);
  if (seat) return withTimer(localRoundViews([seat], null)[0]!, seat, null, timerEnvironment(index));
  const task = tasks.find(t => canonicalProject(t.project) === key && t.prototypeReviews?.some(round => round.id === reviewId));
  const round = task ? readPrototypeReviews(task, index).rounds.find(entry => entry.id === reviewId) : undefined;
  return round && task ? withTimer({ ...round, taskTitle: firstLineTitle(task.text) },
    round.supersededBy || round.hidden ? undefined : task.prototypeReviews?.find(held => held.id === reviewId), task, timerEnvironment(index)) : null;
}

/** The seat's waiting forms and undelivered answers, beside the tasks' rounds. */
export function seatDecisionNotices(project?: string): PrototypeReviewNotice[] {
  try { const index = prototypeDismissals();
    return loadSeatRounds(project).filter(round => !index.has(`prototype:${round.id}`) && (!round.decision || prototypeDeliveryPhase(round.decision.delivery, Date.now()) === "attention"))
    .map(round => {
      const project = canonicalProject(round.project);
      return { ...seatRoundNotice({ ...round, project }), ...(round.decision ? { undelivered: true as const } : {}) };
    }); }
  catch { return []; /* The board read never fails on the seat's questions; the column says so on its own read. */ }
}

/** Waiting notices with their timer's state and deadline, for counts and
    order. Rounds held by another installation carry none. */
export function withNoticeTimers(notices: readonly PrototypeReviewNotice[], tasks: readonly BoardTask[] = []): PrototypeReviewNotice[] {
  if (!notices.some(notice => !notice.undelivered && !notice.timer)) return [...notices];
  const environment = timerEnvironment();
  const byTask = new Map(tasks.map(task => [task.id, task]));
  return notices.map(notice => {
    if (notice.undelivered || notice.timer) return notice;
    const task = notice.taskId === null ? null : byTask.get(notice.taskId) ?? null;
    const round = notice.taskId === null ? findSeatRound(notice.reviewId) : task?.prototypeReviews?.find(held => held.id === notice.reviewId);
    const view = round ? formTimerView(round, task, undefined, environment) : undefined;
    if (!view) return notice;
    return { ...notice, timer: view.state === "operator-only" ? { state: "operator-only" as const } : { state: view.state, at: view.at } };
  });
}

/** A withdrawn form cannot hide an access grant whose explicit revocation
    still needs to be available in Decisions. */
function isActiveNativeApproval(round: PrototypeReviewRound): boolean {
  return Boolean(round.decision && round.nativeAssociation
    && nativeAssociationDecisionApproves(round.decision)
    && nativeAssociationCurrent(round.nativeAssociation));
}

function prototypeDismissals(): ReadonlyMap<string, AttentionDismissalV1> {
  try { return readExistingPrototypeDismissals(); } catch { return new Map(); }
}
