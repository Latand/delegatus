import type { TFunction } from "@/lib/i18n";
import { failEdgeBudgetSpent, failEdgeExhaustion, failEdgeRoundsUsed, pipelineReviewSummary, terminalReviewPark } from "@/lib/pipelines/failEdgeBudget";
import { draftDetail, LEGACY_MERGE_REASONS, MERGE_REASON_PATTERNS, MERGE_REASONS, pendingCheckNames, timedOutChecks, type MergeReasonKey } from "@/lib/forge/mergeReasons";
import type { Pipeline, PipelineStage, StageFinding } from "@/lib/pipelines/types";

import type { KanbanPipeline, KanbanStageChip } from "@/components/kanban/kanbanModel";
import { pipelineActionOptions } from "@/components/kanban/stagesModel";
import { stageAccess, type StageChipState } from "./pipelineModel";
import { currentProviderWait, latestAttempt, stageAttempts } from "@/lib/pipelines/stageChip";
import { pipelineMovedAtMs, stageFindings } from "@/lib/pipelines/laneReads";

const provisionWaitCause: Partial<Record<string, Parameters<TFunction>[0]>> = {
  "provision-step-timeout": "pipelineBlock.provision.cause.stepTimeout",
  "provision-execution-budget-exhausted": "pipelineBlock.provision.cause.executionBudget",
  "toolchain-reply-lost": "pipelineBlock.provision.cause.toolchainReplyLost",
  "waiting-for-provisioning-turn": "pipelineBlock.provision.cause.provisioningTurn",
  "provisioning-owner-expired": "pipelineBlock.provision.cause.ownerExpired",
  "checkout-writer-unverified": "pipelineBlock.provision.cause.checkoutWriter",
};

export { pipelineMovedAtMs, stageFindings };

/*
 * What the one pipeline block (#2072 slice 3, docs/design/phone-kanban.md
 * §3.13, docs/design/desktop-flat-cards.md §4) says about a pipeline, decided
 * once for every density. Pure: no DOM and no React, so a test and each
 * surface that mounts the block read the same answers.
 */

/** The three places the block is drawn: a board card's one line, a task's
    lane row (the desktop card and the phone's task screen), and the pipeline
    screen. */
export type PipelineBlockDensity = "card" | "task" | "screen";

const NEEDS_YOU: ReadonlySet<Pipeline["state"]> = new Set(["needs_decision", "needs_review"]);
const LIVE: ReadonlySet<StageChipState> = new Set(["running", "reviewing", "committing"]);
const ENDED: ReadonlySet<Pipeline["state"]> = new Set(["completed", "closed"]);

/** A pipeline that waits on the operator: its whole block takes the warning tone. */
export const pipelineNeedsYou = (pipeline: Pick<Pipeline, "state">): boolean => NEEDS_YOU.has(pipeline.state);

export const pipelineEnded = (pipeline: Pick<Pipeline, "state">): boolean => ENDED.has(pipeline.state);

/** The mark a stage state draws. The shape carries the state, so it reads
    without colour; the colour is the stage's `STAGE_TONE`. */
export type StageMarkShape = "dot" | "check" | "cross" | "alert" | "ring";

export const STAGE_MARK: Record<StageChipState, StageMarkShape> = {
  pending: "ring",
  skipped: "ring",
  running: "dot",
  committing: "dot",
  reviewing: "dot",
  passed: "check",
  failed: "cross",
  needs_decision: "alert",
};

/** An age to the unit that matters (§3.4: "4m", "1h 5m"): seconds only under
    a minute, never minutes and seconds together. */
export function blockAgeSeconds(seconds: number): number {
  const total = Math.max(0, Math.round(seconds));
  return total >= 60 ? Math.floor(total / 60) * 60 : total;
}

/** The title a pipeline shares with the task it sits on is not drawn twice. */
export function sameTitle(a: string, b: string | null | undefined): boolean {
  if (!b) return false;
  const norm = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return norm(a) === norm(b);
}

/** The stage the lane stands on: the one parked on the operator, else the
    running one, else the failed one, else the first that has not passed. */
export function currentChipIndex(chips: readonly KanbanStageChip[], waitingStageId?: string): number {
  const waiting = waitingStageId ? chips.findIndex(chip => chip.stage.id === waitingStageId) : -1;
  if (waiting >= 0) return waiting;
  const find = (test: (chip: KanbanStageChip) => boolean) => chips.findIndex(test);
  for (const index of [
    find((chip) => chip.state === "needs_decision"),
    find((chip) => LIVE.has(chip.state)),
    find((chip) => chip.state === "failed"),
    find((chip) => chip.state !== "passed" && chip.state !== "skipped"),
  ]) {
    if (index >= 0) return index;
  }
  return Math.max(0, chips.length - 1);
}

/** The chain a card draws on its one line: the pass path, plus a fail branch
    while it holds the work — that is where the lane stands. */
export function cardChain(summary: KanbanPipeline): KanbanStageChip[] {
  const waitingStageId = currentProviderWait(summary.pipeline) ? summary.pipeline.cursor?.stageId : null;
  return summary.chips.filter((chip) => !chip.branch || chip.state === "needs_decision" || LIVE.has(chip.state)
    || waitingStageId === chip.stage.id);
}

/** What a task lane's chain says about one chip, for the vertical chain a
    narrow lane draws (docs/design/narrow-card-stage-chain.md §2). The wide
    row reads only `anchor`, to hang a branch under its gate. */
export type ChainStep = {
  chip: KanbanStageChip;
  /** `first` and `next` are the main line; `branch` hangs off a reviewer. */
  step: "first" | "next" | "branch";
  /** A branch whose reviewer has a stage after it: the main line passes beside it. */
  through: boolean;
  /** Vertical position: a main chip at main index i takes 2i, a branch 2a + 1 under its anchor a. */
  order: number;
  /** The main index the step belongs to: its own for a main chip, its gate's for a branch. The wide row groups a gate with its branches by it. */
  anchor: number;
};

/**
 * The chips in draw order with their place in the vertical chain. A branch's
 * anchor is the main chip whose fail edge leads to it (its reviewer): of
 * several, the one that last fired it, else the first; with none, the last
 * main chip, which leaves the branch at the end.
 */
export function chainSteps(chips: readonly KanbanStageChip[], pipeline?: Pipeline): ChainStep[] {
  const main = chips.filter((chip) => !chip.branch);
  const mainSteps = main.map((chip, index): ChainStep => ({ chip, step: index === 0 ? "first" : "next", through: false, order: 2 * index, anchor: index }));
  const branchSteps = chips.filter((chip) => chip.branch).map((chip): ChainStep => {
    const gates = main.flatMap((candidate, index) => (candidate.stage.onFail?.to === chip.stage.id ? [index] : []));
    /* A fix several gates return to hangs under the gate that last fired it, else under the first. */
    const firedBy = pipeline
      ? stageAttempts(pipeline, chip.stage.id).findLast((attempt) => attempt.activatedBy?.edge === "fail")?.activatedBy?.stageId
      : undefined;
    const fired = firedBy ? gates.find((index) => main[index]!.stage.id === firedBy) : undefined;
    const found = fired ?? gates[0] ?? -1;
    const anchor = found >= 0 ? found : Math.max(0, main.length - 1);
    return { chip, step: "branch", through: anchor < main.length - 1, order: 2 * anchor + 1, anchor };
  });
  return [...mainSteps, ...branchSteps];
}

export type ChainItem =
  | { kind: "stage"; chip: KanbanStageChip }
  | { kind: "passed"; n: number }
  | { kind: "more"; n: number };

/**
 * How a card's chain folds to fit one line (phone-kanban §3.13): the whole
 * chain; the passed stages before the current one as "✓n"; the current stage,
 * the next and "+m"; the current stage and "+m"; the current stage with what
 * comes before and after it counted; the current stage alone. The card tries
 * them in order until one fits, and the current stage is in every one of them.
 * A chain of more than one stage always ends on the current stage alone, which
 * the card draws only once the chain has a line of its own.
 */
export function cardChainLevels(chips: readonly KanbanStageChip[], waitingStageId?: string): ChainItem[][] {
  if (!chips.length) return [[]];
  const current = currentChipIndex(chips, waitingStageId);
  const stage = (chip: KanbanStageChip): ChainItem => ({ kind: "stage", chip });
  const before = chips.slice(0, current);
  const foldable = before.length > 0 && before.every((chip) => chip.state === "passed" || chip.state === "skipped");
  const lead: ChainItem[] = foldable ? [{ kind: "passed", n: before.length }] : before.map(stage);
  const levels: ChainItem[][] = [chips.map(stage)];
  if (foldable) levels.push([...lead, ...chips.slice(current).map(stage)]);
  const afterNext = chips.length - current - 2;
  if (afterNext > 0) levels.push([...lead, stage(chips[current]!), stage(chips[current + 1]!), { kind: "more", n: afterNext }]);
  const after = chips.length - current - 1;
  if (after > 0) levels.push([...lead, stage(chips[current]!), { kind: "more", n: after }]);
  /* The current stage between what comes before it and what comes after, each
     as one count — "+2 → (!) Diagnose" on a lane that stopped on a fail branch. */
  const counted: ChainItem[] = [
    ...(foldable ? lead : before.length ? [{ kind: "more", n: before.length } as ChainItem] : []),
    stage(chips[current]!),
    ...(after > 0 ? [{ kind: "more", n: after } as ChainItem] : []),
  ];
  if (chips.length > 1) levels.push(counted);
  const key = (level: ChainItem[]) => level.map((item) => (item.kind === "stage" ? item.chip.stage.id : `${item.kind}${item.n}`)).join(",");
  const folds = levels.filter((level, index) => index === 0 || key(level) !== key(levels[index - 1]!));
  /* The narrowest: the current stage alone, for a name too long to share its
     line with even the counts. Every level before it holds two items or more. */
  return chips.length > 1 ? [...folds, [stage(chips[current]!)]] : folds;
}

/** An answer the block gives in place, through the board's pipeline actions. */
export type PipelineAnswerAction = "skip-stage" | "retry-stage" | "close" | "continue-review" | "accept-head" | "retry-merge" | "dismiss";

export interface PipelineAnswer {
  action: PipelineAnswerAction;
  /** Skip and retry: the stage the pipeline waits on, as the block showed it. */
  stageId: string | null;
  stageName: string | null;
  /** Skip and retry: the `n` of that stage's latest own attempt, `0` for none. */
  expectedAttempt: number | null;
}

/**
 * Why a lane stopped on a review (#2187 §3.4):
 * - `stop-after-fix`: needs_review, the last fix landed and the pipeline asked
 *   to wait before anyone reviews it;
 * - `park`: a read-only reviewer's spent fail edge that stops before the fix;
 * - `once`: a reviewer that already handed its last findings on and failed
 *   again after another edge looped back through it;
 * - `legacy`: an older `review-loop` flow that ended at its round limit;
 * - `legacy-terminal`: a failed terminal re-check that can accept its head.
 * Any other stop is no review stop, and keeps Skip and Retry on the stage.
 */
export type ReviewStopKind = "stop-after-fix" | "park" | "once" | "legacy" | "legacy-terminal";

export interface ReviewStop {
  kind: ReviewStopKind;
  stage: PipelineStage;
  /** `park`: how many review rounds ran, the last of them failed. */
  rounds: number;
  /** `legacy`: the flow's own state detail stored as the first finding, which
      the reason line now says in words, so the list skips it. */
  hiddenFinding: string | null;
}

/** What a legacy review flow stores as its first finding when it ends at its
    round limit; the engine that wrote it is removed, stored records keep it. */
const LEGACY_ROUND_LIMIT = /^(flow review )?round limit reached$/;
/** The engine's park detail for a spent fail edge (`routeFailedAttempt`). */
const BUDGET_EXHAUSTED = "fail-edge budget exhausted";

export function reviewStop(pipeline: Pipeline): ReviewStop | null {
  if (pipeline.state === "needs_review") {
    const review = pipelineReviewSummary(pipeline);
    const stage = review ? pipeline.stages.find((entry) => entry.id === review.stageId) ?? null : null;
    return stage ? { kind: "stop-after-fix", stage, rounds: 0, hiddenFinding: null } : null;
  }
  if (pipeline.state !== "needs_decision") return null;
  const stage = parkedStage(pipeline);
  if (!stage) return null;
  if (terminalReviewPark(pipeline)) return { kind: "legacy-terminal", stage, rounds: 0, hiddenFinding: null };
  const attempt = latestAttempt(pipeline, stage.id);
  const detail = [pipeline.stateDetail, attempt?.error].filter((text): text is string => Boolean(text));
  if (stage.kind === "review-loop") {
    const first = stageFindings(pipeline, stage.id)[0]?.text.trim() ?? "";
    const hidden = LEGACY_ROUND_LIMIT.test(first) ? first : null;
    if (!hidden && !detail.some((text) => /round limit reached/.test(text))) return null;
    return { kind: "legacy", stage, rounds: 0, hiddenFinding: hidden };
  }
  if (stage.kind !== "run" || !stage.onFail || stageAccess(pipeline, stage) !== "read-only") return null;
  if (!detail.some((text) => text.startsWith(BUDGET_EXHAUSTED))) return null;
  if (failEdgeExhaustion(stage.onFail) === "park") return { kind: "park", stage, rounds: failEdgeRoundsUsed(pipeline, stage) + 1, hiddenFinding: null };
  /* Under the other modes a spent edge parks only once the stage has handed
     its last findings on; a failure with no verdict to hand on parks without
     a fix round, and says so in today's words. */
  return failEdgeBudgetSpent(pipeline, stage) ? { kind: "once", stage, rounds: 0, hiddenFinding: null } : null;
}

/** The findings a stop's answer lists: the stage's own, less the one its
    reason line already says. */
export function reviewStopFindings(pipeline: Pipeline, stop: ReviewStop): StageFinding[] {
  const findings = stageFindings(pipeline, stop.stage.id);
  return stop.hiddenFinding !== null && findings[0]?.text.trim() === stop.hiddenFinding ? findings.slice(1) : findings;
}

export interface PipelineAnswers {
  kind: "decision" | "review" | "merge";
  /** The stage the answer is about: the parked stage, or the review stage. */
  stage: PipelineStage | null;
  /** The quiet answer first, then the primary one. */
  choices: [PipelineAnswer] | [PipelineAnswer, PipelineAnswer];
  /** A stop on a review (§3.4): its reason line and its plain labels. */
  stop: ReviewStop | null;
}

/**
 * What a lane that needs the operator can be answered with, from the same
 * options the board's ⋯ menu reads: a decision is skipped or retried on the
 * stage the pipeline waits on, and a lane that stopped after its last fix
 * (#1938, #2187) or a legacy re-check can be accepted as is. Close stays in the ⋯.
 */
export function pipelineAnswers(pipeline: Pipeline, nameOf: (stage: PipelineStage) => string): PipelineAnswers | null {
  if (mergeNeedsYou(pipeline)) {
    const none = { stageId: null, stageName: null, expectedAttempt: null };
    return { kind: "merge", stage: null, choices: [{ action: "dismiss", ...none }, { action: "retry-merge", ...none }], stop: null };
  }
  if (pipeline.state === "needs_decision") {
    const options = pipelineActionOptions(pipeline);
    if (terminalReviewPark(pipeline)) {
      const stop = reviewStop(pipeline);
      const none = { stageId: null, stageName: null, expectedAttempt: null };
      return { kind: "review", stage: stop?.stage ?? null, choices: [{ action: "accept-head", ...none }], stop };
    }
    const retry = options.find((option) => option.action === "retry-stage");
    if (!retry || retry.refusal || !retry.stageId) return null;
    const stage = pipeline.stages.find((entry) => entry.id === retry.stageId) ?? null;
    const stageName = stage ? nameOf(stage) : retry.stageId;
    const base = { stageId: retry.stageId, stageName, expectedAttempt: retry.attempt };
    const skip = options.find((option) => option.action === "skip-stage");
    const choices: PipelineAnswers["choices"] = skip && !skip.refusal
      ? [{ action: "skip-stage", ...base }, { action: "retry-stage", ...base }]
      : [{ action: "retry-stage", ...base }];
    return { kind: "decision", stage, choices, stop: reviewStop(pipeline) };
  }
  if (pipeline.state === "needs_review") {
    const stop = reviewStop(pipeline);
    const none = { stageId: null, stageName: null, expectedAttempt: null };
    return { kind: "review", stage: stop?.stage ?? null, choices: [{ action: "accept-head", ...none }], stop };
  }
  return null;
}

/** The words on an answer's button. A review stop says what each one does in
    plain words, on the desktop and the phone alike (§3.4); any other decision
    keeps "Skip {stage}" / "Retry {stage}", or the phone's shorter words. */
export function answerLabel(t: TFunction, answers: PipelineAnswers, answer: PipelineAnswer, large: boolean): string {
  if (answer.action === "retry-merge") return t("pipelineBlock.answer.retryMerge");
  if (answer.action === "dismiss") return t("pipelineBlock.answer.leaveOpen");
  if (answer.action === "accept-head") return t("pipelineBlock.answer.acceptAsIs");
  if (answer.action === "continue-review") return t("pipelineBlock.answer.reviewAgain");
  if (answers.stop && answer.action === "skip-stage") return t("pipelineBlock.answer.acceptWithoutReview");
  if (answers.stop && answer.action === "retry-stage") return t("pipelineBlock.answer.reviewAgain");
  if (large) return t(answer.action === "skip-stage" ? "mobile2.pipeline.skip" : answer.action === "retry-stage" ? "mobile2.pipeline.retry" : "mobile2.pipeline.archive");
  return t(`kanban.pipelineAct.label.${answer.action}`, { stage: answer.stageName ?? "" });
}

/** The one line on why a lane stopped on a review, in warning ink (§3.4). */
export function reviewStopReason(t: TFunction, stop: ReviewStop, nameOf: (stage: PipelineStage) => string): string {
  if (stop.kind === "stop-after-fix") return t("pipelineBlock.stop.afterFix");
  if (stop.kind === "park") return t("pipelineBlock.stop.park", { count: stop.rounds });
  if (stop.kind === "legacy-terminal") return t("pipelineBlock.stop.legacyTerminal", { stage: nameOf(stop.stage) });
  if (stop.kind === "once") return t("pipelineBlock.stop.once", { stage: nameOf(stop.stage) });
  return t("pipelineBlock.stop.legacy");
}

/** The stage a lane that needs the operator stands on: the one its answer is about. */
export function parkedStage(pipeline: Pipeline): PipelineStage | null {
  if (pipeline.state === "needs_decision") {
    const id = pipeline.cursor?.stageId ?? null;
    return id ? pipeline.stages.find((stage) => stage.id === id) ?? null : null;
  }
  if (pipeline.state === "needs_review") {
    const review = pipelineReviewSummary(pipeline);
    return review ? pipeline.stages.find((stage) => stage.id === review.stageId) ?? null : null;
  }
  return null;
}

/** The stage the pipeline screen expands (§3.13): the one the lane waits on
    the operator for, else the one it stands on. A finished lane has none. */
export function screenCurrentStageId(summary: KanbanPipeline): string | null {
  const { pipeline, chips } = summary;
  if (pipelineEnded(pipeline)) return null;
  return parkedStage(pipeline)?.id ?? (currentProviderWait(pipeline) ? pipeline.cursor?.stageId : null) ?? chips[currentChipIndex(chips)]?.stage.id ?? null;
}

/**
 * The card's reason line for a lane that needs the operator, in warning ink:
 * a stop on a review says why in one sentence (§3.4), any other decision
 * "Implement failed · 1 finding". The caller adds the age.
 */
export function pipelineReason(t: TFunction, pipeline: Pipeline, nameOf: (stage: PipelineStage) => string, nowMs?: number): string | null {
  if (pipeline.state === "provisioning" && pipeline.stateDetail?.startsWith("waiting for disk space:")) return pipeline.stateDetail;
  const step = pipeline.provisioningStep;
  if (step && nowMs !== undefined && (pipeline.state === "provisioning" || pipeline.state === "needs_decision")) {
    const label = t(`pipelineBlock.provision.${step.step}`);
    const seconds = Math.max(0, Math.floor((nowMs - step.since) / 1_000));
    const waiting = step.status === "waiting";
    if (step.retrying) return t("pipelineBlock.provision.retrying", { step: label, seconds });
    const detail = t(waiting ? "pipelineBlock.provision.retry" : "pipelineBlock.provision.age", { step: label, seconds });
    const cause = waiting ? ` · ${t(provisionWaitCause[step.reason ?? ""] ?? "pipelineBlock.provision.waitCause",
      { reason: step.reason ?? "scheduled" })}`
      + (step.blockerToken ? ` · ${t("pipelineBlock.provision.blocker", { token: step.blockerToken.slice(0, 8) })}` : "") : "";
    return step.status === "parked" && pipeline.stateDetail ? `${detail}${cause} · ${pipeline.stateDetail}` : `${detail}${cause}`;
  }
  const wait = currentProviderWait(pipeline);
  if (wait?.condition.kind === "transient") {
    const reason = t(wait.condition.label === "model at capacity" ? "pipelineBlock.provider.capacity"
      : wait.condition.label === "auth refresh race" ? "pipelineBlock.provider.authRefresh" : "pipelineBlock.provider.transient");
    if (pipeline.state === "needs_decision" || wait.retryCancelled) return t(wait.tries >= 3 ? "pipelineBlock.provider.exhausted" : "pipelineBlock.provider.stopped", { reason, count: wait.tries });
    const time = wait.resumeAt.replace("T", "\u00a0").slice(0, 16).replaceAll("-", "\u2011") + "\u00a0UTC";
    return t("pipelineBlock.provider.waiting", { reason, time });
  }
  const stop = reviewStop(pipeline);
  if (stop) return reviewStopReason(t, stop, nameOf);
  if (pipeline.state === "needs_review") {
    const review = pipelineReviewSummary(pipeline);
    if (!review) return null;
    const current = review.currentHead ? review.currentHead.slice(0, 8) : t("pipelineReview.unknownHead");
    return t("pipelineBlock.reason.review", { current });
  }
  if (pipeline.state !== "needs_decision") return null;
  const stage = parkedStage(pipeline);
  if (!stage) return null;
  const attempt = latestAttempt(pipeline, stage.id);
  const failed = attempt?.state === "failed" || attempt?.verdict?.status === "fail" || attempt?.report?.verdict.status === "fail";
  const findings = stageFindings(pipeline, stage.id).length;
  return [
    t(failed ? "pipelineBlock.reason.failed" : "pipelineBlock.reason.parked", { stage: nameOf(stage) }),
    findings ? t("pipelineVerdict.findings", { count: findings }) : null,
  ].filter(Boolean).join(" · ");
}

/* ── The merge runner's record on a completed lane (#2187 §6) ─────────── */

/** The word a completed lane's merge adds after "done", or null when the lane
    has no merge to speak of (none taken, or cancelled by the setting). */
export type LaneMergeWord = "waiting" | "updating" | "merging" | "stopped" | "merged";

export function laneMergeWord(pipeline: Pick<Pipeline, "state" | "merge" | "integrationHint">): LaneMergeWord | null {
  const merge = pipeline.merge;
  if (pipeline.state !== "completed") return null;
  if (pipeline.integrationHint) return pipeline.integrationHint.reason === "merged" ? "merged" : "waiting";
  if (!merge) return null;
  switch (merge.state) {
    case "queued":
    case "checking":
    case "waiting-checks":
      return "waiting";
    case "refreshing":
    case "updating":
      return "updating";
    case "merging":
      return "merging";
    case "blocked":
      return "stopped";
    case "merged":
      return "merged";
    default:
      return null;
  }
}

/**
 * A completed lane whose merge stopped asks the operator (§4.6) until someone
 * cleared it: "Leave the PR open" is a dismissal made after the merge
 * stopped, and the record stays `blocked`.
 */
export function mergeNeedsYou(pipeline: Pick<Pipeline, "state" | "merge" | "dismissedAt">): boolean {
  const merge = pipeline.merge;
  if (pipeline.state !== "completed" || merge?.state !== "blocked") return false;
  const dismissed = Date.parse(pipeline.dismissedAt ?? "");
  const blocked = Date.parse(merge.blockedAt ?? merge.updatedAt);
  return !(Number.isFinite(dismissed) && dismissed >= blocked);
}

/** A completed lane whose merge is still moving or stopped on the operator is
    not finished business: the boards keep it out of the fold of finished
    lanes, so "waiting for checks" and a stopped merge's answers stay in view. */
export function laneMergeUnsettled(pipeline: Pick<Pipeline, "state" | "merge" | "dismissedAt">): boolean {
  const word = laneMergeWord(pipeline);
  return word === "waiting" || word === "updating" || word === "merging" || mergeNeedsYou(pipeline);
}

export { pendingCheckNames } from "@/lib/forge/mergeReasons";

/** A stopped merge's reason in the operator's words: each sentence the runner
    writes has its key, and GitHub's own words travel as they are. */
export function mergeReasonText(t: TFunction, reason: string | null): string {
  if (!reason) return "";
  const timedOut = timedOutChecks(reason);
  if (timedOut) return `${t("pipelineBlock.mergeReason.checksTimeout")} · ${timedOut}`;
  const detail = draftDetail(reason);
  if (detail) {
    const names = /^waiting for (.+)$/.exec(detail)?.[1];
    const why = names ? t("pipelineBlock.mergeReason.pending", { names }) : mergeReasonDetail(t, detail);
    return `${t("pipelineBlock.mergeReason.draft")} · ${why}`;
  }
  return mergeReasonDetail(t, reason);
}

function mergeReasonDetail(t: TFunction, reason: string): string {
  const key = (Object.keys(MERGE_REASONS) as MergeReasonKey[]).find((candidate) =>
    MERGE_REASONS[candidate] === reason
      || LEGACY_MERGE_REASONS[candidate]?.includes(reason));
  if (key) return t(`pipelineBlock.mergeReason.${key}`);
  const check = MERGE_REASON_PATTERNS.check.exec(reason);
  if (check) return t("pipelineBlock.mergeReason.check", { name: check[1]! })
    + (reason.endsWith(`; ${MERGE_REASONS.requiredUnknown}`) ? `; ${t("pipelineBlock.mergeReason.requiredUnknown")}` : "");
  const merge = MERGE_REASON_PATTERNS.refusedMerge.exec(reason);
  if (merge) return t("pipelineBlock.mergeReason.refusedMerge", { message: merge[1]! });
  const refresh = MERGE_REASON_PATTERNS.refusedRefresh.exec(reason);
  if (refresh) return t("pipelineBlock.mergeReason.refusedRefresh", { message: refresh[1]! });
  const update = MERGE_REASON_PATTERNS.refusedUpdate.exec(reason);
  if (update) return t("pipelineBlock.mergeReason.refusedUpdate", { message: update[1]! });
  return reason;
}

/** One vocabulary for the board and the lane. The raw forge diagnostic never
 * becomes display text. A named check must also appear in this head's rollup. */
export function integrationPresentation(t: TFunction, lane: Pipeline) {
  const word = laneMergeWord(lane);
  if (!word) return null;
  const merge = lane.merge;
  const hint = lane.integrationHint?.reason;
  const draft = draftDetail(merge?.reason ?? null);
  const reason = draft ?? merge?.reason ?? "";
  const timedOut = timedOutChecks(reason);
  const pending = pendingCheckNames(merge) ?? (draft && /^waiting for (.+)$/.exec(draft)?.[1]);
  const checkNames = (timedOut ?? pending ?? "").split(", ").slice(0, 3);
  const check = MERGE_REASON_PATTERNS.check.exec(reason)?.[1];
  const identifiers = [
    lane.integrationHint?.number ?? merge?.prNumber,
    lane.id,
    merge?.mergedHead ?? merge?.head ?? lane.publishedCommit ?? lane.lastPassedCommit,
  ] as const;
  const [number, id, revision] = identifiers;
  const details = [
    number && Number.isSafeInteger(number) ? "PR #" + number : "",
    /^[\w.-]{1,64}$/.test(id) ? id : "",
    /^[0-9a-f]{40}$/i.test(revision ?? "") ? revision!.slice(0, 8) : "",
    ...(merge?.optionalFailedChecks ?? []).slice(0, 3).filter(name => /^[\w .()/+-]{1,80}$/.test(name)),
    ...checkNames.filter(name => /^[\w .()/+-]{1,80}$/.test(name) && merge?.seenChecks?.includes(name)),
    check && /^[\w .()/+-]{1,80}$/.test(check) && merge?.seenChecks?.includes(check) ? check : "",
  ].filter(Boolean).join(" · ");
  const status = hint === "off" || hint === "earlier" ? "paused"
    : hint === "review" || hint === "unavailable" || hint === "closed" ? "stopped"
    : merge?.effectUncertain ? "merging"
    : word === "stopped" && !mergeNeedsYou(lane) ? "leftOpen"
    : merge?.state === "refreshing" ? "resolving"
    : merge?.state === "waiting-checks" ? "checks" : word;
  const key = (Object.keys(MERGE_REASONS) as MergeReasonKey[]).find(k =>
    reason === MERGE_REASONS[k] || LEGACY_MERGE_REASONS[k]?.includes(reason));
  const cause = () => {
    if (status === "merged") return "";
    if (hint) return t(`integration.${hint}`);
    if (status === "merging") return t("integration.confirm");
    if (status === "resolving") return t("integration.merger");
    if (status === "updating") return t("integration.base");
    if (check) return t("integration.failed");
    if (timedOut) return t("pipelineBlock.mergeReason.checksTimeout");
    if (pending) return t("integration.running");
    if (key) return t(`pipelineBlock.mergeReason.${key}`);
    if (reason.startsWith("Waiting for delivery lane ")) return t("integration.writer");
    if (reason.startsWith("GitHub read") || reason.includes("could not be verified")) return t("integration.unavailable");
    if (reason.startsWith("GitHub refused")) return t("integration.refused");
    if (reason.startsWith("Delegatus could not start the refresh")) return t("integration.refresh");
    if (reason.startsWith("PR head moved")) return t("pipelineBlock.mergeReason.headChanged");
    if (reason.includes("review")) return t("integration.review");
    if (reason.includes("capacity")) return t("integration.capacity");
    if (reason.includes("policy")) return t("pipelineBlock.mergeReason.requiredUnknown");
    if (status === "checks") return t("integration.running");
    if (status === "waiting") return t(merge?.state === "checking" ? "integration.setup" : "integration.order");
    return t("integration.unknown");
  };
  return { status: t(`integration.${status}`), reason: cause(), details, owner: t("integration.queue") };
}
