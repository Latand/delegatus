"use client";

import { AgentMemoryCapNote } from "@/components/AgentMemoryCapNote";
import { Flag, Link2, Settings } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { useLocale, type TFunction } from "@/lib/i18n";
import { parseCpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import { pipelineCompletedUnreviewed } from "@/lib/pipelines/failEdgeBudget";
import { pipelineTaskFinishState } from "@/lib/pipelines/taskFinish";
import type { Pipeline, PipelineStage, PipelineStageReportEntry, StageFinding } from "@/lib/pipelines/types";
import { humanizeDuration } from "@/components/turnDuration";
import { fmtAge } from "@/components/utils";
import { WorkLinkRow, WorkLinkText } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { CountCircle, identityTitle, NextPill, StageIdentity, StagePlaceLine, StagePlaceMark } from "@/components/kanban/identityMarks";
import type { KanbanPipeline, KanbanStageChip } from "@/components/kanban/kanbanModel";
import { ChevronDown, ChevronRight, MoreGlyph, svgProps } from "@/components/kanban/kanbanGlyphs";
import { STAGE_TONE } from "@/components/kanban/pipelineGraph";
import {
  arcTitle, GraphEditLine, GraphGlyph, graphStateWord, loopArcs, pipelineProgress, pipelineTitle, ReturnSuffix, spentEdgeSentence, StageReportLine, StageToneMark,
  type LoopArc,
} from "@/components/kanban/PipelineSection";

/* The stage mark lives beside the model glyph that stands in for it, which
   the graph draws on a loop strip too. */
export { StageToneMark } from "@/components/kanban/PipelineSection";
import { StageGlyph } from "@/components/kanban/StageGlyph";
import { stageIdentity } from "@/components/kanban/stageIdentity";
import { stageDraftable, type PipelineActionKind } from "@/components/kanban/stagesModel";
import type { ManagedOn } from "./remoteLaneSummary";

import {
  latestAttempt, pipelineReviewHeads, pipelineStagePosition, pipelineStateLabel, stageChipLabel, stageConfigurable, stageDisplayName, stageLatestAttemptPlace, stageNames, stageRoleAside,
  type StageChipState,
  type StageNavTarget,
  attemptStateLabel,
  stageAgentRowModel,
  stageCloudTaskUrl,
} from "./pipelineModel";
import {
  blockAgeSeconds, cardChain, chainSteps, cardChainLevels, heavyQueueText, laneMergeWord, pendingCheckNames, mergeNeedsYou, mergeReasonText, parkedStage, pipelineAnswers, pipelineEnded, pipelineMovedAtMs, pipelineNeedsYou, pipelineReason, reviewStopFindings, reviewStopReason, sameTitle, screenCurrentStageId, STAGE_MARK, stageFindings,
  type ChainItem, type PipelineAnswers, type PipelineBlockDensity, type ReviewStop,
} from "./pipelineBlockModel";
import { currentHeavyQueue, currentProviderWait } from "@/lib/pipelines/stageChip";
import type { PipelinePorts } from "@/components/kanban/pipelinePorts";
import { laneAnswerDelivery, laneQuestion } from "./laneQuestion";
import { LaneAnswerDeliveryLine, LaneQuestionForm } from "./LaneQuestionForm";
import { laneState } from "@/components/kanban/cardState";
import { attachPipelineCreationLink, dismissPipelineCreation, retryPipelineCreationRead, type CreationCard } from "@/hooks/useFiles";

/** Accepted operations are read-only cards; they have no stage controls. */
export function PipelineCreationBlock({ creation, controls = true }: { creation: CreationCard; controls?: boolean }) {
  const { t } = useLocale();
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const actionClass = "btn min-h-11 rounded-control border border-border bg-card px-3 text-left text-ui font-semibold text-primary shadow-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
  const attach = async () => {
    setLinkBusy(true);
    try { setLinkError(await attachPipelineCreationLink(creation.id)); }
    finally { setLinkBusy(false); }
  };
  return <div className="pblock" data-creation={creation.receipt ? creation.id : undefined} data-creation-state={creation.status}>
    <p className="pb-reason" role="status">{t(`pipelineCreation.${creation.status}`)}</p>
    {creation.status === "refused" ? <p className="pb-reason">{t("pipelineCreation.reason")}</p> : null}
    {creation.recoveryUnavailable ? <p className="pb-reason">{t("pipelineCreation.persistence")}</p> : null}
    {linkError ? <p className="pb-reason" role="alert">{linkError}</p> : null}
    {controls && creation.status === "linkPending" ? <button type="button" className={actionClass} disabled={linkBusy} onClick={() => void attach()}>{t("pipelineCreation.attach")}</button> : null}
    {controls && creation.status === "unavailable" ? <button type="button" className={actionClass} onClick={() => void retryPipelineCreationRead()}>{t("pipelineCreation.retry")}</button> : null}
    {controls && creation.status === "refused" ? <button type="button" className={actionClass} onClick={() => dismissPipelineCreation(creation.id)}>{t("pipelineCreation.dismiss")}</button> : null}
  </div>;
}

/*
 * One pipeline, drawn by one component everywhere it appears (#2072 slice 3;
 * docs/design/phone-kanban.md §3.13, docs/design/desktop-flat-cards.md §4,
 * variant B). It reads the desktop's `KanbanPipeline` summary and draws it at
 * one of three densities:
 *
 * - `card`: a board card's line. The chain folds to one line of 22 px pills,
 *   the age and the PR ride beside it as passive text, and a lane that needs
 *   the operator adds its reason in warning ink. Nothing in it is a control:
 *   the card around it is one button.
 * - `task`: a task's lane row, the desktop card's and the phone task
 *   screen's. No frame of its own, a hairline above it: a head line (title
 *   unless it is the task's, state word, age, ›), the chain with its PR and
 *   issue chips at the end, and the answer in place when the lane needs the
 *   operator.
 * - `screen`: the pipeline screen's body, the phone's Stages view (slice 6).
 *   The title, the chips with "Attach", a numbered stage list with the passed
 *   stages folded, the current stage expanded with the answer inside it, and
 *   the waiting stages compact with their ⚙. Here a stage's row also carries
 *   who runs it: engine mark, model, effort and role.
 *
 * The pill is the phone's: an outline with no fill around a mark and the
 * stage's name. The mark is the glyph of the model the stage runs on, with its
 * state on it (docs/design/model-glyphs.md); a model with no glyph keeps the
 * mark whose shape carries the state and whose colour is the stage's
 * `STAGE_TONE`, the one tone map the desktop graph reads. Engine, model and
 * effort in words are in the pill's tooltip, the Stages sheet and the graph,
 * not on the pill. A fail edge rides the failing pill as "↺ 1/2".
 */

const LIVE = new Set<StageChipState>(["running", "reviewing", "committing"]);

/** How many findings the answer lists before counting the rest. */
const ANSWER_FINDINGS = 1;

interface Suffix { arc: LoopArc; title: string }

/** Who runs a stage, for the pill's tooltip and label (#1743): engine, model
    and effort left the pill for its hover, the Stages sheet and the graph. A
    record written before stages carried their resolved role names nobody. */
function whoRuns(t: TFunction, pipeline: Pipeline, stage: PipelineStage): string | null {
  return stage.effectiveRole ? identityTitle(t, stageIdentity(pipeline, stage)) : null;
}

/** Each fail edge, by the stage that fails. At rest it draws nothing and its
    sentence stays in that pill's tooltip; once it fired, the pill carries it. */
function loopSuffixes(t: TFunction, summary: KanbanPipeline, nameOf: (stage: PipelineStage) => string): Map<string, Suffix> {
  return new Map(loopArcs(summary)
    .map((arc) => [arc.loop.from.id, { arc, title: arcTitle(t, arc, nameOf(arc.loop.from), nameOf(arc.loop.to)) }] as const));
}

const drawn = (suffix: Suffix | null): suffix is Suffix => Boolean(suffix && suffix.arc.state !== "rest");

function StagePill({ pipeline, chip, name, suffix, interactive, selected, onOpen, onCard }: {
  pipeline: Pipeline;
  chip: KanbanStageChip;
  name: string;
  suffix: Suffix | null;
  /** A pill that opens the stage's conversation where it has one. */
  interactive: boolean;
  selected: boolean;
  onOpen?: (pipeline: Pipeline, stage: PipelineStage) => void;
  /** The pill is on a card's one-line chain: it opens an agent that exists
      (the card holds no form for one that has not started) and is plain text
      where nothing opens. `face` says the chain sits inside one button, the
      phone card's face, where a pill cannot be a button: it marks itself and
      the face resolves the tap (`stageAt`). */
  onCard?: "button" | "face";
}) {
  const { t } = useLocale();
  const state = graphStateWord(t, chip.state);
  const attempt = latestAttempt(pipeline, chip.stage.id);
  const conversation = Boolean(attempt?.agentPath || attempt?.conversationId);
  const openable = interactive && Boolean(onOpen) && (conversation || (!onCard && stageDraftable(pipeline, chip.stage.id)));
  const who = whoRuns(t, pipeline, chip.stage);
  const rework = chip.rework ? t("kanban.graph.workingAgain") : null;
  const aria = [
    chip.rounds ? t("kanban.stageAriaRounds", { stage: name, state, count: chip.rounds }) : t("kanban.stageAria", { stage: name, state }),
    rework,
    who,
    suffix?.title,
  ].filter(Boolean).join(". ");
  const hover = [[name, state, rework, who].filter(Boolean).join(" · "), suffix?.title].filter(Boolean).join(" · ");
  const className = `pb-pill tone-${STAGE_TONE[chip.state]} st-${chip.state}${attempt ? "" : " waiting"}${chip.branch ? " side" : ""}${chip.rework ? " rework" : ""}${selected ? " selected" : ""}`;
  /* The wide row hangs a branch under its gate and drops the word "branch" (the elbow says it), so the word is its own span. */
  const label = chip.branch ? t("kanban.branch", { stage: name }) : name;
  const branchWord = chip.branch ? t("kanban.branch", { stage: "" }).trim() : "";
  const identity = chip.stage.effectiveRole ? stageIdentity(pipeline, chip.stage) : null;
  const body = (
    <>
      <StageGlyph state={chip.state} model={identity} live={chip.rework} motion={chip.motion} fallback="mark" />
      <span className="pb-name">
        {branchWord && label.startsWith(branchWord) ? <><span className="pb-branch-word">{branchWord}</span>{label.slice(branchWord.length)}</> : label}
      </span>
      {chip.rounds ? <CountCircle n={chip.rounds} tone="neutral" label={t("kanban.stageAriaRounds", { stage: name, state, count: chip.rounds })} /> : null}
      {drawn(suffix) ? <ReturnSuffix arc={suffix.arc} title={suffix.title} /> : null}
      {/* The glyph is what last ran; a configuration that moved on since says
          what runs next, beside it, without a hover. */}
      {identity?.next ? <NextPill next={identity.next} expanded={false} glyph /> : null}
      {identity?.place ? <StagePlaceMark place={identity.place} /> : null}
    </>
  );
  if (onCard === "face" && interactive && conversation) {
    return <span className={className} data-stage={chip.stage.id} data-stage-open={chip.stage.id} title={hover}>{body}</span>;
  }
  return openable ? (
    <button type="button" className={className} data-stage={chip.stage.id} data-attempt-path={attempt?.agentPath} aria-label={aria} title={hover} onClick={() => onOpen!(pipeline, chip.stage)}>
      {body}
    </button>
  ) : (
    <span className={className} data-stage={chip.stage.id} title={hover} {...(interactive && !onCard ? { role: "img", "aria-label": aria } : {})}>
      {body}
    </span>
  );
}

/** The chain as a row that wraps: the pass path joined by arrows, each stage in a unit with the fail branches that return to it. A narrow lane draws the units' steps flat and reads their order (pipelineBlock.css). */
function ChainPills({ summary, nameOf, suffixes, selected, onOpenStage }: {
  summary: KanbanPipeline;
  nameOf: (stage: PipelineStage) => string;
  suffixes: ReadonlyMap<string, Suffix>;
  selected: ReadonlySet<string>;
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
}) {
  const pill = (chip: KanbanStageChip) => (
    <StagePill
      pipeline={summary.pipeline}
      chip={chip}
      name={nameOf(chip.stage)}
      suffix={suffixes.get(chip.stage.id) ?? null}
      interactive
      selected={selected.has(chip.stage.id)}
      onOpen={onOpenStage}
    />
  );
  const steps = chainSteps(summary.chips, summary.pipeline);
  const mains = steps.filter((entry) => entry.step !== "branch");
  const hasBranch = steps.length > mains.length;
  /* The last gate with a branch and the stages after it form one unit: its branch may use the room to the lane's right edge, under them. */
  const tail = hasBranch ? Math.max(...steps.filter((entry) => entry.step === "branch").map((entry) => entry.anchor)) : mains.length;
  const units = mains.filter((entry) => entry.anchor <= tail);
  return (
    <div className="pb-pills" data-chain={summary.pipeline.id} data-branches={hasBranch ? "1" : undefined}>
      {units.map((gate) => {
        const isTail = hasBranch && gate.anchor === tail;
        const members = [
          gate,
          ...(isTail ? mains.filter((entry) => entry.anchor > tail) : []),
          ...steps.filter((entry) => entry.step === "branch" && entry.anchor === gate.anchor),
        ];
        const columns = members.filter((entry) => entry.step !== "branch").length;
        return (
          <span
            key={gate.chip.stage.id}
            className="pb-unit"
            data-tail={isTail ? "1" : undefined}
            style={isTail ? { "--pb-columns": `${"auto auto ".repeat(columns - 1)}auto 1fr` } as CSSProperties : undefined}
          >
            {members.map(({ chip, step, through, order }, index) => (
              <span
                key={chip.stage.id}
                className="pb-step"
                data-step={step}
                data-through={through ? "1" : undefined}
                data-late={step !== "branch" && index > 0 ? "1" : undefined}
                style={{ "--pb-order": order, ...(step !== "branch" && index > 0 ? { "--pb-gc": 2 * index + 1 } : {}) } as CSSProperties}
              >
                {step === "next" ? <span className="pb-arrow" aria-hidden="true">→</span> : null}
                {pill(chip)}
              </span>
            ))}
          </span>
        );
      })}
    </div>
  );
}

/**
 * The card's chain on one line (§3.13): the widest fold that fits, measured,
 * never cutting the current stage. A card gets its width late (the board lays
 * cards out lazily), so a new width starts the fold over. When the counted
 * fold does not fit beside the age and the PR, the chain takes the line alone,
 * they move to the line below, and the folds are tried again down to the
 * current stage alone. A name too long even for that wraps inside its pill:
 * no pill in the fold ellipsizes, so every fold that settles shows it whole.
 */
function CardLine({ summary, nameOf, suffixes, age, tail, opens, onOpenStage }: {
  summary: KanbanPipeline;
  nameOf: (stage: PipelineStage) => string;
  suffixes: ReadonlyMap<string, Suffix>;
  age: React.ReactNode;
  tail: React.ReactNode;
  /** Whether the pills open their agent, and how: as buttons, or through the button around the chain. */
  opens: "button" | "face" | null;
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
}) {
  const { t } = useLocale();
  const levels = useMemo(() => cardChainLevels(cardChain(summary), currentProviderWait(summary.pipeline) ? summary.pipeline.cursor?.stageId : undefined), [summary]);
  /* A chain that changed starts the fold over, as a new width does. */
  const key = `${summary.pipeline.id}|${levels.map((level) => level.map((item) => (item.kind === "stage" ? `${item.chip.stage.id}:${item.chip.state}` : `${item.kind}${item.n}`)).join(",")).join("/")}`;
  const [fit, setFit] = useState({ key, width: 0, level: 0, alone: false, wrap: false });
  const current = fit.key === key ? fit : { key, width: fit.width, level: 0, alone: false, wrap: false };
  /* The current stage alone waits for a line of its own: beside the age and
     the PR, the counts around it are worth more than the one line. */
  const lastBeside = levels.length > 1 ? levels.length - 2 : 0;
  const line = useRef<HTMLSpanElement>(null);
  const pills = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = line.current;
    if (!element) return;
    const measure = () => {
      const width = Math.round(element.clientWidth);
      setFit((previous) => (previous.width === width ? previous : { key: previous.key, width, level: 0, alone: false, wrap: false }));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const { width, level, alone, wrap } = current;
  const levelCount = levels.length;
  const measureOverflow = useCallback(() => {
    const element = pills.current;
    if (!element || !width || wrap) return;
    const available = element.clientWidth;
    if (!available || element.scrollWidth <= available + 0.5) return;
    setFit((previous) => {
      // Several resize notifications may describe the same rendered fold.
      if (previous.width !== width || (previous.key === key
        && (previous.level !== level || previous.alone !== alone || previous.wrap !== wrap))) return previous;
      if (level < (alone ? levelCount - 1 : lastBeside)) return { key, width, level: level + 1, alone, wrap };
      if (!alone) return { key, width, level: 0, alone: true, wrap: false };
      return { key, width, level, alone, wrap: true };
    });
  }, [key, width, level, alone, wrap, levelCount, lastBeside]);
  useLayoutEffect(() => {
    const element = pills.current;
    if (!element || typeof ResizeObserver !== "function") return;
    measureOverflow();
    const observer = new ResizeObserver(measureOverflow);
    // The strip responds to space left by the age and PR. Its steps respond
    // to new labels, counts or fonts even when the strip stays clipped.
    observer.observe(element);
    for (const step of element.children) observer.observe(step);
    return () => observer.disconnect();
  }, [measureOverflow]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver !== "function") measureOverflow();
  });
  const items = levels[Math.min(current.level, levels.length - 1)]!;
  const item = (entry: ChainItem, index: number) => (
    <span key={entry.kind === "stage" ? entry.chip.stage.id : `${entry.kind}-${index}`} className="pb-step">
      {index > 0 ? <span className="pb-arrow" aria-hidden="true">→</span> : null}
      {entry.kind === "stage" ? (
        <StagePill pipeline={summary.pipeline} chip={entry.chip} name={nameOf(entry.chip.stage)} suffix={suffixes.get(entry.chip.stage.id) ?? null} interactive={opens !== null} selected={false} onOpen={onOpenStage} onCard={opens ?? "button"} />
      ) : entry.kind === "passed" ? (
        <span className="pb-pill tone-ok st-passed fold" data-fold="passed" title={t("pipelineBlock.foldPassed", { count: entry.n })}>
          <StageToneMark state="passed" />
          <span className="pb-name">{entry.n}</span>
        </span>
      ) : (
        <span className="pb-pill more" data-fold="more" title={t("pipelineBlock.foldMore", { count: entry.n })}>
          <span className="pb-name">+{entry.n}</span>
        </span>
      )}
    </span>
  );
  return (
    <>
      <span className="pb-line" ref={line} data-fold-level={current.level} data-alone={current.alone ? "1" : undefined} data-wrap={current.wrap ? "1" : undefined}>
        <span className="pb-pills fold" ref={pills}>{items.map(item)}</span>
        {current.alone ? null : <>{age}<span className="pb-grow" />{tail}</>}
      </span>
      {current.alone ? <span className="pb-line sub">{age}<span className="pb-grow" />{tail}</span> : null}
    </>
  );
}

/** The first `shown` findings, each a severity chip beside its text, then
    how many more there are. */
function FindingList({ findings, shown }: { findings: readonly StageFinding[]; shown: number }) {
  const { t } = useLocale();
  if (!findings.length) return null;
  return (
    <ul className="stage-findings" data-stage-findings={findings.length}>
      {findings.slice(0, shown).map((finding, index) => (
        <li key={index} data-severity={finding.severity ?? "none"}>
          <span className="sev">{finding.severity ?? t("kanban.stageReport.unranked")}</span>
          <span className="text">{finding.text}</span>
        </li>
      ))}
      {findings.length > shown ? <li className="more">{t("kanban.stageReport.moreFindings", { count: findings.length - shown })}</li> : null}
    </ul>
  );
}

/** The report a lane that needs a decision is answered from: the parked
    stage's own report and first finding, or the reason when it filed none. */
function DecisionReport({ pipeline, stage, names, nameOf, reason: withReason = true }: {
  pipeline: Pipeline;
  stage: PipelineStage | null;
  names: ReadonlyMap<string, string>;
  nameOf: (stage: PipelineStage) => string;
  /** Draw the generic reason line: a caller that leads with the stop's own sentence leaves it out. */
  reason?: boolean;
}) {
  const { t } = useLocale();
  const report: PipelineStageReportEntry | null = stage ? (pipeline.stageReports ?? []).filter((entry) => entry.stageId === stage.id).at(-1) ?? null : null;
  if (report && currentProviderWait(pipeline)?.condition.kind !== "transient") return <StageReportLine pipeline={pipeline} entry={report} names={names} shown={ANSWER_FINDINGS} />;
  const reason = withReason ? pipelineReason(t, pipeline, nameOf) : null;
  return (
    <>
      {reason ? <p className="stage-report" data-provider-wait={currentProviderWait(pipeline)?.condition.kind === "transient" ? "" : undefined}>{reason}</p> : null}
      <FindingList findings={stage ? stageFindings(pipeline, stage.id) : []} shown={ANSWER_FINDINGS} />
    </>
  );
}

/** A lane stopped on a review (#2187 §3.4): one line on why, in warning ink,
    then the review's findings as the stage reported them. A stop after the
    last fix keeps the two heads in the line's tooltip. */
function ReviewStopReport({ pipeline, stop, nameOf }: {
  pipeline: Pipeline;
  stop: ReviewStop;
  nameOf: (stage: PipelineStage) => string;
}) {
  const { t } = useLocale();
  const heads = stop.kind === "stop-after-fix" ? pipelineReviewHeads(t, pipeline) : null;
  return (
    <>
      <p className="stage-report" data-review-stop={stop.kind} title={heads ?? undefined}>{reviewStopReason(t, stop, nameOf)}</p>
      <FindingList findings={reviewStopFindings(pipeline, stop)} shown={ANSWER_FINDINGS} />
    </>
  );
}

/** What the lane stopped on: why it stopped on a review, the review heads of
    a spent review budget, or the parked stage's report. */
export function AnswerReport({ pipeline, answers, names, nameOf, reason = true, questionShown = false, ports }: {
  pipeline: Pipeline;
  answers: PipelineAnswers;
  names: ReadonlyMap<string, string>;
  nameOf: (stage: PipelineStage) => string;
  /** Leave out the generic «needs a decision» line when the caller states the stop's own reason first. */
  reason?: boolean;
  /** The caller already shows the stage's question above: the answer form does not repeat it. */
  questionShown?: boolean;
  /** The pipeline reads and writes of the surface the report sits on. */
  ports?: PipelinePorts;
}) {
  const { t } = useLocale();
  if (answers.kind === "merge") return <p className="stage-report" data-merge-stop={pipeline.id}>{t("pipelineBlock.merge.reason", { reason: mergeReasonText(t, pipeline.merge?.reason ?? null) })}</p>;
  if (answers.stop) return <ReviewStopReport pipeline={pipeline} stop={answers.stop} nameOf={nameOf} />;
  if (answers.kind === "review") return <p className="review-heads" data-review-heads={pipeline.id}>{pipelineReviewHeads(t, pipeline)}</p>;
  /* A stage that asked the operator a question (#5088) is answered here, with
     or without a live orchestrator seat. */
  const question = laneQuestion(pipeline);
  return (
    <>
      {/* The form's first line states the stop, so the stage's generic report
          line would say it twice: only the findings stay. */}
      {question
        ? <FindingList findings={stageFindings(pipeline, question.stage.id)} shown={ANSWER_FINDINGS} />
        : <DecisionReport pipeline={pipeline} stage={answers.stage} names={names} nameOf={nameOf} reason={reason} />}
      {question ? <LaneQuestionForm key={`${question.pipelineId}:${question.stage.id}:${question.attempt}`} question={question} stageName={nameOf(question.stage)} showText={!questionShown} {...(ports ? { ports } : {})} /> : null}
    </>
  );
}

/** A completed lane whose last fix no reviewer saw says so, muted, on a line
    of its own under the chain (#1938 kept, #2187 §3.5): in the head the words
    cut the lane's title. */
function UnreviewedNote({ pipeline }: { pipeline: Pipeline }) {
  const { t } = useLocale();
  // Retained legacy follow-up receipts survive as unknown store fields.
  // Current lanes create no such tasks.
  const receipt = (pipeline as Pipeline & { reviewBudgetSpent?: { followUp?: { taskId?: unknown; title?: unknown } } }).reviewBudgetSpent?.followUp;
  const followUp = typeof receipt?.taskId === "string" && receipt.taskId.trim()
    && typeof receipt.title === "string" && receipt.title.trim() ? { taskId: receipt.taskId, title: receipt.title } : null;
  const unreviewed = pipelineCompletedUnreviewed(pipeline);
  if (!unreviewed && !followUp) return null;
  return <>
    {unreviewed ? <p className="pb-unreviewed" data-pipeline-unreviewed={pipeline.id}>{t("pipelineBlock.unreviewedFix", { count: unreviewed.findings })}</p> : null}
    {followUp ? <p className="pb-unreviewed"><button type="button" className="inline-flex min-h-11 items-center text-left text-accent underline underline-offset-2" data-pipeline-follow-up={followUp.taskId}
      onClick={(event) => {
        event.stopPropagation();
        window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id: followUp.taskId } }));
      }}>{followUp.title}</button></p> : null}
  </>;
}

/** The task a lane row speaks about: the one it sits on, else the first it
    finishes or finished. */
function finishTaskOf(pipeline: Pipeline, taskId: string | null | undefined): string | null {
  return taskId ?? pipeline.finishesTaskIds?.[0] ?? pipeline.taskFinishes?.[0]?.taskId ?? null;
}

/** Whether the chain row carries the flag (marked, or finished). */
function finishFlagShown(pipeline: Pipeline, taskId: string | null | undefined): boolean {
  const task = finishTaskOf(pipeline, taskId);
  const state = task ? pipelineTaskFinishState(pipeline, task) : null;
  return state !== null && state.kind !== "waits";
}

/** #2187 §6: a lane marked as finishing its task says so at the end of its
    chain row, before the PR chip, muted; once it has, in success ink. The
    lane's head stays free of it: there it cut the lane title at 1440. */
function FinishFlag({ pipeline, taskId }: { pipeline: Pipeline; taskId: string | null | undefined }) {
  const { t } = useLocale();
  const task = finishTaskOf(pipeline, taskId);
  const state = task ? pipelineTaskFinishState(pipeline, task) : null;
  if (!state || state.kind === "waits") return null;
  return (
    <span className="pb-finish" data-pipeline-finish={state.kind} data-pipeline-finish-for={pipeline.id}>
      <Flag className="pb-finish-icon" aria-hidden />
      {t(state.kind === "finished" ? "pipelineBlock.finish.done" : "pipelineBlock.finish.marked")}
    </span>
  );
}

/** #2187 §5.3: a finished marked lane whose task's move to Done waits on
    other open pipelines says so on a line of its own under the chain. */
function FinishWaitNote({ pipeline, taskId }: { pipeline: Pipeline; taskId: string | null | undefined }) {
  const { t } = useLocale();
  const task = finishTaskOf(pipeline, taskId);
  const state = task ? pipelineTaskFinishState(pipeline, task) : null;
  if (state?.kind !== "waits") return null;
  return (
    <p className="pb-finish-wait" data-pipeline-finish="waits" data-pipeline-finish-for={pipeline.id} data-pipeline-finish-open={state.open}>
      <Flag className="pb-finish-icon" aria-hidden />
      {t("pipelineBlock.finish.waits", { count: state.open })}
    </p>
  );
}

/** What a completed lane's merge adds after "done" (#2187 §6), in its ink:
    waiting for checks with how long, updating from main, merging, merge
    stopped, merged. Null when the lane has no merge to speak of. */
export function laneMergeText(t: TFunction, pipeline: Pipeline, nowMs: number): string | null {
  const word = laneMergeWord(pipeline);
  if (!word) return null;
  if (word !== "waiting") return t(`pipelineBlock.merge.${word}`);
  const since = Date.parse(pipeline.merge?.requestedAt ?? "");
  const age = Number.isFinite(since) ? humanizeDuration(blockAgeSeconds((nowMs - since) / 1000)) : "";
  return t("pipelineBlock.merge.waiting", { age }).replace(/ · $/, "");
}

function MergeWord({ pipeline, nowMs }: { pipeline: Pipeline; nowMs: number }) {
  const { t } = useLocale();
  const text = laneMergeText(t, pipeline, nowMs);
  if (!text) return null;
  return (
    <>
      <span className="pb-sep" aria-hidden="true">·</span>
      <span className="pb-merge" data-merge-state={laneMergeWord(pipeline)!}>{text}</span>
    </>
  );
}

/** The line under a completed lane's chain about its merge (#2187 §6): the
    waiting hint, who merged it, or a stopped merge someone already answered
    with "Leave the PR open", in muted ink. A stop still asking is the answer
    panel's. */
function MergeStatusNote({ pipeline }: { pipeline: Pipeline }) {
  const { t } = useLocale();
  const word = laneMergeWord(pipeline);
  if (!word || mergeNeedsYou(pipeline)) return null;
  if (word === "waiting" || word === "updating") {
    const names = pendingCheckNames(pipeline.merge);
    return <p className="pb-merge-note" data-merge-note="waiting">{names ? t("pipelineBlock.mergeReason.pending", { names }) : t("pipelineBlock.merge.waitingHint")}</p>;
  }
  if (word === "merged" && pipeline.merge?.by === "auto-merge") return <p className="pb-merge-note" data-merge-note="merged">{t("pipelineBlock.merge.byDelegatus")}</p>;
  if (word === "stopped") return <p className="pb-merge-note" data-merge-note="stopped">{t("pipelineBlock.merge.reason", { reason: mergeReasonText(t, pipeline.merge?.reason ?? null) })}</p>;
  return null;
}

function MergeNote({ pipeline, checksInHeader }: { pipeline: Pipeline; checksInHeader?: boolean }) {
  const { t } = useLocale();
  const names = pipeline.merge?.optionalFailedChecks ?? [];
  return <>
    {!checksInHeader && <MergeStatusNote pipeline={pipeline} />}
    {names.length > 0 && <p className="pb-merge-note" data-merge-note="optional-failures">{t("pipelineBlock.merge.optionalFailures", { names: names.join(", ") })}</p>}
  </>;
}

/** What the lane stopped on: what the stage said, its findings, the merge's
    reason or the review's heads. The answers themselves are the lane's ⋯
    (docs/design/calm-task-cards-build.md §6.2): the orchestrator gives them
    by itself, and the operator overrides it there. */
function AnswerPanel({ pipeline, answers, names, nameOf, ports }: {
  pipeline: Pipeline;
  answers: PipelineAnswers;
  names: ReadonlyMap<string, string>;
  nameOf: (stage: PipelineStage) => string;
  ports?: PipelinePorts;
}) {
  return (
    <div className="pb-answer" data-answer={answers.kind}>
      <AnswerReport pipeline={pipeline} answers={answers} names={names} nameOf={nameOf} ports={ports} />
    </div>
  );
}

/** How far from a pill a tap still lands on it: the pill is 22 px tall, so 11 px
    above and below make the 44 px a finger needs, and half the 4 px gap sideways. */
const PILL_REACH = { x: 2, y: 11 };

/** The stage a tap at (x, y) landed on in a card whose pills are marked
    `data-stage-open` (`stagesInFace`): the nearest pill within reach, or null
    for a tap on the card itself. */
export function stageAt(face: Element, x: number, y: number): { pipelineId: string; stageId: string } | null {
  let best: { pipelineId: string; stageId: string } | null = null;
  let nearest = Infinity;
  for (const pill of face.querySelectorAll<HTMLElement>("[data-stage-open]")) {
    const rect = pill.getBoundingClientRect();
    const dx = Math.max(rect.left - x, 0, x - rect.right);
    const dy = Math.max(rect.top - y, 0, y - rect.bottom);
    if (dx > PILL_REACH.x || dy > PILL_REACH.y) continue;
    const pipelineId = pill.closest<HTMLElement>("[data-pipeline]")?.dataset.pipeline;
    const distance = dx * dx + dy * dy;
    if (pipelineId && distance < nearest) { nearest = distance; best = { pipelineId, stageId: pill.dataset.stageOpen! }; }
  }
  return best;
}

export interface PipelineBlockProps {
  summary: KanbanPipeline;
  density: PipelineBlockDensity;
  /** The clock the ages are measured against, in ms. */
  nowMs: number;
  /** The task the block sits on: a pipeline titled like it draws no title. */
  taskTitle?: string | null;
  /** That task's id: whether the lane finishes it is said on the row (#2187 §6). */
  taskId?: string | null;
  /** Stage ids whose conversation or first message is open where the block is. */
  selected?: ReadonlySet<string>;
  /** The pipeline action this page sent and the server has not answered. */
  acting?: PipelineActionKind | null;
  /** Task density: «Graph» opens the Stages sheet with its graph shown. */
  onOpenGraph?: (pipeline: Pipeline) => void;
  /** Task and screen density: a pill opens its stage. Card density: a pill whose
      stage has an agent opens that agent, on the closed card as on the open one
      (a lane managed elsewhere has none to open). */
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
  /** Card density inside one button (the phone card's face): the pills cannot be
      buttons there, so the face reads which one a tap landed on (`stageAt`). */
  stagesInFace?: boolean;
  /** Screen density: opens a recorded earlier attempt through the normal reader. */
  onOpenAttempt?: (target: StageNavTarget) => void;
  /** The head's ›: the Stages sheet on the desktop, the pipeline screen on the phone. */
  onOpenStages?: (pipeline: Pipeline) => void;
  onMenu?: (pipeline: Pipeline, anchor: HTMLElement) => void;
  /** Every PR and issue link of the pipeline, with the attach form (#2059). */
  onWorkLinks?: (target: WorkLinkTarget, anchor: HTMLElement) => void;
  /** Card density: the warning line naming why the lane stopped. The closed
      desktop card and the phone card leave it to their state line. */
  reasonLine?: boolean;
  /** The task card already shows this lane's required checks. */
  checksInHeader?: boolean;
  /** Screen density: a waiting stage's ⚙, which opens its configuration. */
  onConfigureStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
  /** Screen density: what the host knows about a stage's conversation, which
      is whether it can open it and the agent's latest line. Absent, the
      attempt's own ids decide and no line is drawn. */
  stageConversation?: (stage: PipelineStage) => StageConversation;
  /** Screen density: the heading, which the screen's bar watches to take the
      title once it scrolls away. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  /** Screen density inside another screen (the phone task screen, #2148): no
      heading, since the screen above names the task, and no Attach, which is
      on the pipeline screen one tap away. The "Stages" line is that tap, with
      the lane's age and its ⋯ at the end. */
  embedded?: boolean;
  /** Card density: what the card adds about its other pipelines ("+1
      paused"), at the right end of the block's last line. */
  aside?: React.ReactNode;
  /** The lane runs on another machine and this block draws what that machine
      published (docs/design/synced-task-card.md §6): the chain and the state
      words as at home, and none of the ways to act on it. A lane that waits on
      a person says where to answer instead of offering the answer. */
  managedOn?: ManagedOn;
  /** Task density, a draft lane made from a conversation: its Start, at the
      head of the lane's tail, and the line that says what holds it back. */
  start?: React.ReactNode;
  startNote?: React.ReactNode;
  /** Stages density: a control right under the last stage row, before the loops and Attach. */
  afterStages?: React.ReactNode;
  /** The surface's pipeline reads and writes, which a lane question's answer goes through (#5088). */
  ports?: PipelinePorts;
}

export interface StageConversation {
  openable: boolean;
  latest: string | null;
}

const NO_STAGES: ReadonlySet<string> = new Set();

export function PipelineBlock(props: PipelineBlockProps) {
  const { summary, density, nowMs } = props;
  const { t } = useLocale();
  const { pipeline } = summary;
  const names = useMemo(() => stageNames(t, pipeline), [t, pipeline]);
  const nameOf = (stage: PipelineStage) => names.get(stage.id) ?? stageChipLabel(t, stage);
  const links = useWorkLinks().of({ kind: "pipeline", id: pipeline.id });
  const suffixes = loopSuffixes(t, summary, nameOf);
  /* Amber is the operator's alone: a stop the orchestrator handles, or one
     someone cleared, takes no warning tone (§5.1). */
  const owner = laneState(pipeline).owner;
  const needs = pipelineNeedsYou(pipeline);
  const seatStop = owner === "seat";
  const moved = pipelineMovedAtMs(pipeline);
  const selected = props.selected ?? NO_STAGES;
  const title = pipelineTitle(t, pipeline);
  const providerReason = currentProviderWait(pipeline)?.condition.kind === "transient" ? pipelineReason(t, pipeline, nameOf, nowMs) : null;
  const progress = providerReason ?? pipelineProgress(t, summary, nameOf);
  /* The CPU queue and the machine's heavy check queue both say their place in grey. */
  const cpuWaiting = !!parseCpuQueueDetail(pipeline.stateDetail) || !!currentHeavyQueue(pipeline);
  const answers = props.managedOn ? null : pipelineAnswers(pipeline, nameOf);
  const root = {
    "data-pipeline": pipeline.id,
    "data-density": density,
    "data-lane-state": pipeline.state,
    "data-needs": owner === "you" ? "1" : undefined,
    "data-seat-stop": seatStop ? "1" : undefined,
    /* A stop nobody is asked about (an automatic retry, a cleared wait) waits in grey. */
    "data-stop-waits": (needs || currentProviderWait(pipeline) || laneMergeWord(pipeline) === "stopped") && owner === "waiting" ? "1" : undefined,
  };

  if (density === "card") {
    const age = moved === null ? "" : humanizeDuration(blockAgeSeconds((nowMs - moved) / 1000));
    const text = props.managedOn ? null : <WorkLinkText resolved={links} testId={pipeline.id} className="pb-pr" />;
    if (pipelineEnded(pipeline)) {
      return (
        <span className="pblock" {...root} data-managed={props.managedOn ? "" : undefined}>
          <span className="pb-line ended">
            <span className="pb-ended">
              <StageToneMark state="passed" />
              {[pipelineStateLabel(t, pipeline.state), laneMergeText(t, pipeline, nowMs), age].filter(Boolean).join(" · ")}
            </span>
            <span className="pb-grow" />
            {text}
          </span>
          {props.aside ? <span className="pb-line sub"><span className="pb-grow" /><span className="pb-aside" data-pipeline-aside={pipeline.id}>{props.aside}</span></span> : null}
        </span>
      );
    }
    const reason = props.managedOn ? props.managedOn.reason : props.reasonLine === false ? null : pipelineReason(t, pipeline, nameOf, nowMs);
    /* Running says itself in the live pill; any other state that is not the
       operator's to answer says its word beside the age. */
    const word = needs || seatStop || pipeline.state === "running" ? null : pipelineStateLabel(t, pipeline.state);
    const ageNode = reason ? null : <span className="pb-age">{[word, age].filter(Boolean).join(" · ")}</span>;
    const reasonLine = reason ? <span className="pb-reason" data-pipeline-reason={pipeline.id}>{pipeline.provisioningStep ? reason : [reason, age].filter(Boolean).join(" · ")}</span> : null;
    const aside = props.aside ? <span className="pb-aside" data-pipeline-aside={pipeline.id}>{props.aside}</span> : null;
    return (
      <span className="pblock" {...root} data-managed={props.managedOn ? "" : undefined}>
        {cpuWaiting ? (
          <span className="pb-line sub">
            <span className="min-w-0 [overflow-wrap:anywhere]" data-cpu-queue>{progress}</span>
            <span className="pb-grow" />{text}
          </span>
        ) : <CardLine summary={summary} nameOf={nameOf} suffixes={suffixes} age={ageNode} tail={text} opens={props.managedOn || !props.onOpenStage ? null : props.stagesInFace ? "face" : "button"} onOpenStage={props.onOpenStage} />}
        {aside ? (
          <span className={`pb-line${reasonLine ? " reason" : " sub"}`}>{reasonLine}<span className="pb-grow" />{aside}</span>
        ) : reasonLine}
      </span>
    );
  }

  if (density === "screen") {
    return <ScreenBlock {...props} names={names} nameOf={nameOf} suffixes={suffixes} answers={answers} root={root} />;
  }

  /* Task density: the lane row. */
  const showTitle = !sameTitle(title, props.taskTitle);
  /* Running is implied by the live pill; every other state is a word in its tone. */
  const word = pipeline.state === "running" ? null : pipelineStateLabel(t, pipeline.state);
  /* A completed lane's merge word stands in for its age (#2187 §6): the two
     side by side cut the lane's title at 1440 in uk. */
  const age = moved === null || laneMergeWord(pipeline) ? null : fmtAge(moved / 1000);
  const managed = props.managedOn ?? null;
  /* An answer on its way says where it stands; the question it answers is past. */
  const report = !managed && !needs && !laneAnswerDelivery(pipeline) && pipeline.stageReports?.length ? pipeline.stageReports.at(-1)! : null;
  const openerBody = (
    <>
      {showTitle ? <span className="pb-title" data-pipeline-title={pipeline.id}>{title}</span> : null}
      <span className="pb-meta">
        {word ? <span className="pstate-word" data-pstate={pipeline.state}>{word}</span> : null}
        <MergeWord pipeline={pipeline} nowMs={nowMs} />
        {word && age ? <span className="pb-sep" aria-hidden="true">·</span> : null}
        {age ? <span className="pb-when">{age}</span> : null}
      </span>
    </>
  );
  /* A lane managed elsewhere has no stages sheet to open: its head is text. */
  const opener = managed ? (
    <span className="pb-open managed" data-open-stages={pipeline.id}>{openerBody}</span>
  ) : (
    <button
      type="button"
      className="pb-open"
      data-open-stages={pipeline.id}
      aria-label={`${t("kanban.pipelineAria", { title, progress })}. ${t("kanban.stages.expandTitle")}`}
      title={pipeline.task || title}
      disabled={!props.onOpenStages}
      onClick={() => props.onOpenStages?.(pipeline)}
    >
      {openerBody}
      <ChevronRight />
    </button>
  );
  const acting = !managed && props.acting ? <span className="pb-acting" role="status" data-pipeline-acting={props.acting}>{t(`kanban.pipelineAct.pending.${props.acting}`)}</span> : null;
  const controls = managed ? null : (
    <>
      {/* The card draws the chain only; its graph is the Stages sheet's. */}
      {props.onOpenGraph ? (
        <button
          type="button"
          className="pb-icon pb-graph-toggle"
          aria-label={t("kanban.graph.showGraph")}
          title={t("kanban.graph.graph")}
          data-graph-toggle={pipeline.id}
          onClick={() => props.onOpenGraph!(pipeline)}
        >
          <GraphGlyph />
        </button>
      ) : null}
      {props.onMenu ? (
        <button
          type="button"
          className="pb-icon"
          aria-label={t("kanban.pipelineAct.menu")}
          aria-haspopup="menu"
          data-pipeline-menu={pipeline.id}
          onClick={(event) => props.onMenu!(pipeline, event.currentTarget)}
        >
          <MoreGlyph />
        </button>
      ) : null}
    </>
  );
  /* One head (#2148). When the lane carries the task's own title and
     its actions live in the card's ⋯ (no `onMenu` of its own), the stage
     chain IS the head: the age and the way into the stages trail it on the
     same row, and nothing above it repeats the card. A lane with a title or a
     menu of its own keeps its head row; at 390 px the chain, the age and a
     44 px ⋯ do not fit one line. */
  const chainHead = !showTitle && !props.onMenu;
  const laneReason = !managed && !answers ? providerReason ?? (pipeline.state === "provisioning" ? pipelineReason(t, pipeline, nameOf, nowMs) : null) : null;
  return (
    <div className="pblock" role="group" aria-label={t("kanban.pipelineAria", { title, progress })} {...root} data-managed={managed ? "" : undefined}>
      {chainHead ? null : (
        <div className="pb-head">
          {opener}
          {acting}
          <span className="pb-grow" />
          {managed ? null : props.start}
          {controls}
        </div>
      )}
      {cpuWaiting ? <p className="pb-line sub" data-cpu-queue>{progress}</p> : null}
      <div className={!managed && finishFlagShown(pipeline, props.taskId) ? "pb-chain has-finish" : "pb-chain"}>
        <ChainPills summary={summary} nameOf={nameOf} suffixes={suffixes} selected={selected} onOpenStage={managed ? undefined : props.onOpenStage} />
        {managed ? null : <FinishFlag pipeline={pipeline} taskId={props.taskId} />}
        {managed ? null : <WorkLinkRow resolved={links} showNoPr className="pb-links" testId={pipeline.id} onMore={props.onWorkLinks ? (anchor) => props.onWorkLinks!({ kind: "pipeline", id: pipeline.id }, anchor) : undefined} />}
        {chainHead ? <span className="pb-tail">{acting}{managed ? null : props.start}{controls}{opener}</span> : null}
      </div>
      {managed ? null : props.startNote}
      {laneReason ? <p className="pb-reason" data-pipeline-reason={pipeline.id}>{laneReason}</p> : null}
      {managed ? (
        managed.note ? <p className="pb-note" data-managed-on={managed.host}>{managed.note}</p> : null
      ) : (
        <>
          {answers?.kind === "merge" && props.checksInHeader ? null : answers ? (
            <AnswerPanel pipeline={pipeline} answers={answers} names={names} nameOf={nameOf} ports={props.ports} />
          ) : needs ? (
            <div className="pb-answer">
              {pipeline.state === "needs_review"
                ? <p className="review-heads" data-review-heads={pipeline.id}>{pipelineReviewHeads(t, pipeline)}</p>
                : <DecisionReport pipeline={pipeline} stage={parkedStage(pipeline)} names={names} nameOf={nameOf} />}
            </div>
          ) : null}
          {answers ? null : <LaneAnswerDeliveryLine pipeline={pipeline} nameOf={(id) => names.get(id) ?? id} />}
          <FinishWaitNote pipeline={pipeline} taskId={props.taskId} />
          <UnreviewedNote pipeline={pipeline} />
          <MergeNote pipeline={pipeline} checksInHeader={props.checksInHeader} />
        </>
      )}
      {report ? <div className="pb-note"><StageReportLine pipeline={pipeline} entry={report} names={names} /></div> : null}
      {!managed && pipeline.graphEdits?.length ? <GraphEditLine edit={pipeline.graphEdits.at(-1)!} /> : null}
    </div>
  );
}

/** Where the lane stands, as the pipeline screen's bar says it (§3.13): the
    state word in its tone, the stage it is on — the number its row carries in
    the list below — and how long since it moved. A finished lane has no stage
    to stand on and says its age alone. */
export function PipelineStateLine({ summary, nowMs }: { summary: KanbanPipeline; nowMs: number }) {
  const { t } = useLocale();
  const { pipeline } = summary;
  const current = screenCurrentStageId(summary);
  const index = current ? summary.chips.findIndex((chip) => chip.stage.id === current) : -1;
  const { k, n } = index >= 0 ? { k: index + 1, n: summary.chips.length } : pipelineStagePosition(pipeline);
  const moved = pipelineMovedAtMs(pipeline);
  const position = t("kanban.stages.position", { k, n });
  /* The stage it stands on, in the one attempt caption (#1892), then where
     that stage sits in the lane. A long name truncates; its number stays. */
  const stage = index >= 0 && !pipelineEnded(pipeline) ? summary.chips[index]!.stage : null;
  const attempts = stage ? summary.views.get(stage.id)?.attempts ?? 0 : 0;
  const parts = [
    pipelineEnded(pipeline) ? null : position.charAt(0).toLocaleLowerCase() + position.slice(1),
    moved === null ? null : humanizeDuration(blockAgeSeconds((nowMs - moved) / 1000)),
  ].filter((part): part is string => Boolean(part));
  const waiting = pipeline.state === "running" && Boolean(currentProviderWait(pipeline) || currentHeavyQueue(pipeline));
  const head = (
    <>
      <span className="pstate-word" data-pstate={waiting ? "waiting" : pipeline.state}>{waiting ? t("pipelinePresentation.waiting") : pipelineStateLabel(t, pipeline.state)}</span>
      <MergeWord pipeline={pipeline} nowMs={nowMs} />
    </>
  );
  const tail = parts.map((part, index) => (
    <span key={index} className="pb-statepart">
      <span className="pb-sep" aria-hidden="true">·</span>
      {part}
    </span>
  ));
  if (!stage) return <span className="pb-stateline" data-pipeline-stateline={pipeline.id}>{head}{tail}</span>;
  /* On a stage the line is two rows that never wrap (the bar holds 44 px):
     the state and the stage, then where it sits and how long since it moved. */
  return (
    <span className="pb-stateline" data-pipeline-stateline={pipeline.id} data-stateline-rows="">
      <span className="pb-staterow">
        {head}
        <span className="pb-statepart pb-statestage" data-stateline-stage={stage.id}>
          <span className="pb-sep" aria-hidden="true">·</span>
          <span className="pb-statename">{stageDisplayName(t, stage)}</span>
          {attempts > 1 ? <span className="pb-attempt">{` · ${attempts}`}</span> : null}
        </span>
      </span>
      {tail.length ? <span className="pb-staterow">{tail}</span> : null}
    </span>
  );
}

const ATTEMPT_LIVE: ReadonlySet<string> = new Set(["running", "reviewing", "committing"]);

/**
 * The pipeline screen's body (§3.13), the phone's Stages view: the title as
 * the heading, the chips with Attach, then the numbered stages. The passed
 * stages before the current one fold into one row that opens in place; the
 * current stage is expanded with its report, the agent's latest line, the fail
 * edges that touch it, the answer when the lane waits on it, and "Open
 * conversation"; a waiting stage is one compact row with its ⚙. Each fail edge
 * is spelled in the desktop's loop words under the list.
 */
function ScreenBlock(props: PipelineBlockProps & {
  names: ReadonlyMap<string, string>;
  nameOf: (stage: PipelineStage) => string;
  suffixes: ReadonlyMap<string, Suffix>;
  answers: PipelineAnswers | null;
  root: Record<string, string | undefined>;
}) {
  const { summary, nowMs, names, nameOf, suffixes, answers, afterStages, ports } = props;
  const { t } = useLocale();
  const { pipeline } = summary;
  const links = useWorkLinks().of({ kind: "pipeline", id: pipeline.id });
  const [passedOpen, setPassedOpen] = useState(false);
  const chips = summary.chips;
  const ended = pipelineEnded(pipeline);
  const needs = pipelineNeedsYou(pipeline);
  const stopOwner = laneState(pipeline).owner;
  const parked = parkedStage(pipeline);
  const currentId = screenCurrentStageId(summary);
  /* An accepted answer waiting on the current stage is said in that stage's
     body, in place of its running line; elsewhere it stays under the head. */
  const delivery = laneAnswerDelivery(pipeline);
  const deliveryHere = Boolean(delivery && currentId && delivery.answer.stageId === currentId);
  /* The stage that asked: its question stands in the answer form, under the form's status line. */
  const askedId = answers ? laneQuestion(pipeline)?.stage.id ?? null : null;
  const currentIndex = currentId ? chips.findIndex((chip) => chip.stage.id === currentId) : -1;
  const before = currentIndex > 0 ? chips.slice(0, currentIndex).filter((chip) => !chip.branch) : [];
  /* A passed stage whose conversation works again (#1744) is live work, so it
     keeps its row and its "working again", and nothing before it folds. */
  const foldPassed = before.length > 1 && before.every((chip) => (chip.state === "passed" || chip.state === "skipped") && !chip.rework);
  const folded = foldPassed && !passedOpen ? new Set(before.map((chip) => chip.stage.id)) : new Set<string>();
  const selected = props.selected ?? NO_STAGES;
  const arcs = loopArcs(summary);
  const ago = (ms: number) => t("mobile2.pipeline.started", { age: humanizeDuration(blockAgeSeconds((nowMs - ms) / 1000)) });
  const conversationOf = (stage: PipelineStage): StageConversation => {
    if (props.stageConversation) return props.stageConversation(stage);
    const attempt = latestAttempt(pipeline, stage.id);
    return { openable: Boolean(attempt?.agentPath || attempt?.conversationId) || stageDraftable(pipeline, stage.id), latest: null };
  };

  /* The fail edges this stage stands in, in the loop words: the work it runs
     because another stage failed, and what its own failures spent. */
  const arcLines = (stage: PipelineStage) => arcs.flatMap((arc) => {
    const from = nameOf(arc.loop.from);
    const to = nameOf(arc.loop.to);
    /* A retry in place is not "running because it failed": its budget line says it. */
    if (arc.live && arc.loop.to.id === stage.id && arc.loop.from.id !== stage.id) return [{ id: arc.id, text: t("kanban.loopLive", { from, to }) }];
    if (arc.loop.from.id !== stage.id || arc.state === "rest") return [];
    if (arc.parked) return [{ id: arc.id, text: t("kanban.loopParkedHere", { from }) }];
    return [{
      id: arc.id,
      text: [t("kanban.loopNames", { from, to }), t("kanban.loopUsed", { fired: arc.loop.fired, max: arc.loop.max }), arc.state === "exhausted" ? spentEdgeSentence(t, arc, from, to) : null].filter(Boolean).join(" · "),
    }];
  });

  /* A paused lane holds its stage (§3.13): the stage draws no live tone and no
     pulse, its mark is hollow and it says the lane's word, "paused". It keeps
     its place, its expansion and its conversation; Resume is the bar's ⋯. */
  const held = (chip: KanbanStageChip): boolean => pipeline.state === "paused" && LIVE.has(chip.state);

  /* What the current stage last did: its own report for its latest attempt,
     else the attempt as it stands, "Builder running · 6m". */
  const stageNow = (chip: KanbanStageChip) => {
    const attempt = latestAttempt(pipeline, chip.stage.id);
    const report = (pipeline.stageReports ?? []).filter((entry) => entry.stageId === chip.stage.id).at(-1) ?? null;
    if (report && (!attempt || report.attempt === attempt.n)) return <StageReportLine pipeline={pipeline} entry={report} names={names} shown={ANSWER_FINDINGS} />;
    if (!attempt) return null;
    if (pipeline.cursor?.stageId === chip.stage.id && currentProviderWait(pipeline)?.condition.kind === "transient") {
      return <p className="stage-report" data-stage-now={chip.stage.id}>{pipelineReason(t, pipeline, nameOf, nowMs)}</p>;
    }
    const queued = pipeline.cursor?.stageId === chip.stage.id ? heavyQueueText(t, pipeline) : null;
    if (queued) return <p className="stage-report" data-stage-now={chip.stage.id} data-heavy-queue>{queued}</p>;
    const live = ATTEMPT_LIVE.has(attempt.state);
    const at = Date.parse((live ? attempt.startedAt : attempt.completedAt ?? attempt.startedAt) ?? "");
    const age = Number.isFinite(at) ? (live ? humanizeDuration(blockAgeSeconds((nowMs - at) / 1000)) : ago(at)) : "";
    return (
      <>
        <p className="stage-report" data-stage-now={chip.stage.id}>
          {t("kanban.stageReport.line", { who: stageChipLabel(t, chip.stage), outcome: held(chip) ? pipelineStateLabel(t, pipeline.state) : graphStateWord(t, chip.state), age })}
        </p>
        <FindingList findings={stageFindings(pipeline, chip.stage.id)} shown={ANSWER_FINDINGS} />
      </>
    );
  };

  const row = (chip: KanbanStageChip, index: number) => {
    const { stage } = chip;
    const isCurrent = stage.id === currentId;
    const agent = stageAgentRowModel(pipeline, stage.id);
    const cloudUrl = stageCloudTaskUrl(pipeline, stage.id);
    const conversation = conversationOf(stage);
    const openable = Boolean(props.onOpenStage) && conversation.openable;
    const configurable = !conversation.openable && Boolean(props.onConfigureStage) && stageConfigurable(pipeline, stage.id);
    const suffix = suffixes.get(stage.id) ?? null;
    const name = nameOf(stage);
    /* The stage a lane that needs the operator stands on takes the lane's
       amber and its state word; its mark keeps the stage's own shape. */
    const waitsOnYou = needs && stage.id === parked?.id;
    const isHeld = held(chip);
    const shown: StageChipState = isHeld ? "pending" : chip.state;
    /* Amber only where the operator answers; the orchestrator's stop takes its tone. */
    const tone = waitsOnYou ? (stopOwner === "seat" ? "seat" : stopOwner === "you" ? "needs" : STAGE_TONE[shown]) : STAGE_TONE[shown];
    const state = waitsOnYou || isHeld ? pipelineStateLabel(t, pipeline.state) : graphStateWord(t, shown);
    const identity = stage.effectiveRole ? stageIdentity(pipeline, stage) : null;
    const who = whoRuns(t, pipeline, stage);
    const place = stageLatestAttemptPlace(pipeline, stage.id);
    const aside = stageRoleAside(t, stage);
    const words = [
      aside,
      /* A role-less review loop's aside already names it: say it once. */
      stage.kind === "review-loop" && aside !== t("pipelineStrip.reviewStage") ? t("mobile2.pipeline.review") : null,
    ].filter(Boolean).join(" · ");
    /* One attempt caption (#1892): «Critique · 2» in the name, from the
       stage's second own attempt. */
    const attemptN = place.attempt !== null && place.attempts > 1 ? place.attempt : null;
    /* A settled stage whose conversation works again says so under its state (#1744). */
    const rework = chip.rework ? t("kanban.graph.workingAgain") : null;
    const aria = [t("kanban.stageAria", { stage: name, state }), rework, who, suffix?.title].filter(Boolean).join(". ");
    const head = (
      <>
        <span className="pb-num">{index + 1}</span>
        <span className="pb-stage-main">
          <span className="pb-stage-title">
            <StageGlyph state={shown} model={identity} live={chip.rework} motion={chip.motion} fallback="mark" badge={false} />
            {/* The number flows after the name's last word, wrapped or not. */}
            <span className="pb-name">{chip.branch ? t("kanban.branch", { stage: name }) : name}{attemptN !== null ? <span className="pb-attempt">{` · ${attemptN}`}</span> : null}</span>
            {chip.rounds ? <CountCircle n={chip.rounds} tone="neutral" label={t("kanban.stageAriaRounds", { stage: name, state, count: chip.rounds })} /> : null}
            {suffix ? <ReturnSuffix arc={suffix.arc} title={suffix.title} /> : null}
          </span>
          {identity || words ? (
            <span className="pb-stage-ident">
              {identity ? <StageIdentity identity={identity} density="line" glyph /> : null}
              {words ? <span className="pb-ident-words">{identity ? `· ${words}` : words}</span> : null}
            </span>
          ) : null}
          {identity?.place?.movedLocal ? <StagePlaceLine place={identity.place} /> : null}
        </span>
        <span className={`pb-stage-state tone-${tone}`}>
          {state}
          {rework ? <span className="pb-rework">{rework}</span> : null}
        </span>
      </>
    );
    /* A stage that has run opens its conversation from its row, the current
       one from the "Open conversation" row under its report; a stage still
       open to configuration opens its settings. */
    const control = configurable ? (
      <button type="button" className="pb-stage-row" data-stage-configure={stage.id} aria-haspopup="dialog" aria-label={`${t("mobile2.pipeline.configure", { stage: name })}. ${aria}`} title={who ?? undefined} onClick={() => props.onConfigureStage!(pipeline, stage)}>
        {head}
        <Settings className="pb-gear" aria-hidden />
      </button>
    ) : openable && !isCurrent ? (
      <button type="button" className={`pb-stage-row${selected.has(stage.id) ? " selected" : ""}`} data-stage-open={stage.id} aria-label={`${t("mobile2.pipeline.openStage", { stage: name })}. ${aria}`} title={who ?? undefined} onClick={() => props.onOpenStage!(pipeline, stage)}>
        {head}
        <ChevronRight />
      </button>
    ) : <div className="pb-stage-row" title={who ?? undefined}>{head}</div>;
    const edges = isCurrent ? arcLines(stage) : [];
    const latest = isCurrent && ATTEMPT_LIVE.has(chip.state) ? conversation.latest : null;
    return (
      <li
        key={stage.id}
        className={`pb-stage tone-${tone}${isCurrent ? " current" : ""}`}
        data-stage={stage.id}
        data-stage-state={chip.state}
        data-stage-held={isHeld ? "1" : undefined}
        data-stage-rework={chip.rework ? "1" : undefined}
        data-stage-current={isCurrent ? "1" : undefined}
      >
        {control}
        <AgentMemoryCapNote cap={latestAttempt(pipeline, stage.id)?.memoryCap} />
        {isCurrent || agent.target || cloudUrl || agent.earlier.length ? (
          <div className="pb-stage-body">
            {agent.question && !(isCurrent && askedId === stage.id) ? <p className="pb-latest whitespace-pre-wrap" data-stage-question={stage.id}>{agent.question}</p> : null}
            {isCurrent && answers ? (
              <div className="pb-answer" data-answer={answers.kind}>
                <AnswerReport pipeline={pipeline} answers={answers} names={names} nameOf={nameOf} questionShown={Boolean(agent.question) && askedId !== stage.id} ports={ports} />
                {edges.map((edge) => <p key={edge.id} className="pb-edge" data-stage-edge={edge.id}>{`↺ ${edge.text}`}</p>)}
                {answers.kind === "review" && answers.stage && !answers.stop ? <FindingList findings={stageFindings(pipeline, answers.stage.id)} shown={ANSWER_FINDINGS} /> : null}
              </div>
            ) : isCurrent ? (
              <>
                {deliveryHere ? <LaneAnswerDeliveryLine pipeline={pipeline} nameOf={(id) => names.get(id) ?? id} /> : stageNow(chip)}
                {latest ? <p className="pb-latest" data-stage-latest={stage.id}>{t("pipelineBlock.latest", { text: latest })}</p> : null}
                {edges.map((edge) => <p key={edge.id} className="pb-edge" data-stage-edge={edge.id}>{`↺ ${edge.text}`}</p>)}
              </>
            ) : null}
            {openable && agent.target ? (
              <button type="button" className="pb-open-conv" data-open-conversation={stage.id} aria-label={t("mobile2.pipeline.openStage", { stage: name })} onClick={() => props.onOpenStage!(pipeline, stage)}>
                <span>{t("pipelineStage.openAgent")}</span>
                <ChevronRight />
              </button>
            ) : null}
            {cloudUrl ? (
              <a className="pb-open-conv" data-open-cloud={stage.id} href={cloudUrl} target="_blank" rel="noopener noreferrer" aria-label={t("pipelineStage.openCloudTaskAria", { stage: name })}>
                <span>{t("pipelineStage.openCloudTask")}</span>
                <ChevronRight />
              </a>
            ) : null}
            {agent.earlier.length && props.onOpenAttempt ? (
              <details data-stage-attempts={stage.id}>
                <summary className="min-h-11 cursor-pointer content-center text-label text-secondary">{t("pipelineVerdict.priorAttempts")}</summary>
                {agent.earlier.map((attempt) => (
                  <button key={attempt.n} type="button" className="pb-open-conv" data-open-attempt={attempt.n} onClick={() => props.onOpenAttempt!(attempt.target)}>
                    <span>{t("pipelineVerdict.attemptLine", { n: attempt.position, status: attemptStateLabel(t, attempt.state) })}</span>
                    <ChevronRight />
                  </button>
                ))}
              </details>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  };
  /* A finished lane has no current stage: what closed it is the last report. */
  const lastReport = ended ? (pipeline.stageReports ?? []).at(-1) ?? null : null;
  const moved = pipelineMovedAtMs(pipeline);
  /* The links say what the lane produced, under its title; attaching one by
     hand is rare, so it is a row of its own after the stages (#2148). */
  const hasLinks = Boolean(links?.links.length || links?.noPr);
  const hasFlag = finishFlagShown(pipeline, props.taskId);
  const provisioning = pipeline.state === "provisioning" || pipeline.provisioningStep?.status === "parked"
    ? pipelineReason(t, pipeline, nameOf, nowMs) : null;
  /* The CPU queue and the machine's heavy check queue both say their place in grey. */
  const cpuWaiting = !!parseCpuQueueDetail(pipeline.stateDetail) || !!currentHeavyQueue(pipeline);
  return (
    <section className="pblock" aria-label={t("kanban.pipelineAria", { title: pipelineTitle(t, pipeline), progress: pipelineProgress(t, summary, nameOf) })} {...props.root}>
      {props.embedded ? null : <h2 className="pb-heading" ref={props.headingRef} data-pipeline-heading={pipeline.id}>{pipelineTitle(t, pipeline)}</h2>}
      {provisioning ? <p className="pb-reason" data-pipeline-reason={pipeline.id}>{provisioning}</p> : null}
      {cpuWaiting ? <p className="pb-reason" data-cpu-queue>{pipelineProgress(t, summary, nameOf)}</p> : null}
      {hasLinks || hasFlag ? (
        <div className="pb-links-row">
          <FinishFlag pipeline={pipeline} taskId={props.taskId} />
          {hasLinks ? <WorkLinkRow resolved={links} showNoPr className="pb-links" testId={pipeline.id} /> : null}
        </div>
      ) : null}
      {answers || deliveryHere ? null : <LaneAnswerDeliveryLine pipeline={pipeline} nameOf={(id) => names.get(id) ?? id} />}
      <FinishWaitNote pipeline={pipeline} taskId={props.taskId} />
      <UnreviewedNote pipeline={pipeline} />
      <MergeNote pipeline={pipeline} />
      {props.answers?.kind === "merge" ? (
        <AnswerPanel pipeline={pipeline} answers={props.answers} names={names} nameOf={nameOf} />
      ) : null}
      {lastReport ? <div className="pb-note"><StageReportLine pipeline={pipeline} entry={lastReport} names={names} shown={ANSWER_FINDINGS} /></div> : null}
      {props.embedded ? (
        <div className="pb-section-row">
          <button type="button" className="pb-section pb-section-open" data-open-stages={pipeline.id} data-stages-count={pipeline.stages.length} disabled={!props.onOpenStages} onClick={() => props.onOpenStages?.(pipeline)}>
            {t("mobile2.pipeline.stages")}
            <span className="pb-count">{pipeline.stages.length}</span>
            {moved === null ? null : <span className="pb-count">· {humanizeDuration(blockAgeSeconds((nowMs - moved) / 1000))}</span>}
            <ChevronRight />
          </button>
          {props.onMenu ? (
            <button type="button" className="pb-icon" aria-label={t("kanban.pipelineAct.menu")} aria-haspopup="menu" data-pipeline-menu={pipeline.id} onClick={(event) => props.onMenu!(pipeline, event.currentTarget)}>
              <MoreGlyph />
            </button>
          ) : null}
        </div>
      ) : (
        <p className="pb-section" data-stages-count={pipeline.stages.length}>
          {t("mobile2.pipeline.stages")}
          <span className="pb-count">{pipeline.stages.length}</span>
        </p>
      )}
      <ol className="pb-stages" data-chain={pipeline.id}>
        {foldPassed ? (
          <li className="pb-stage passed-fold tone-ok">
            <button
              type="button"
              className="pb-stage-row"
              aria-expanded={passedOpen}
              data-passed-fold={before.length}
              aria-label={[t("pipelineBlock.passedRow", { count: before.length }), ...before.map((chip) => nameOf(chip.stage))].join(" · ")}
              onClick={() => setPassedOpen((open) => !open)}
            >
              <span className="pb-num">{`1–${before.length}`}</span>
              <span className="pb-stage-main">
                <span className="pb-stage-title">
                  <StageToneMark state="passed" />
                  <span className="pb-name">{t("pipelineBlock.passedRow", { count: before.length })}</span>
                </span>
                <span className="pb-stage-ident"><span className="pb-ident-words">{before.map((chip) => nameOf(chip.stage)).join(" · ")}</span></span>
              </span>
              <ChevronDown />
            </button>
          </li>
        ) : null}
        {chips.map((chip, index) => (folded.has(chip.stage.id) ? null : row(chip, index)))}
      </ol>
      {afterStages}
      {summary.loops.length ? (
        <ul className="pb-loops">
          {summary.loops.map((loop) => (
            <li key={`${loop.from.id}:${loop.to.id}`}>{`↺ ${t("kanban.loopRest", { from: nameOf(loop.from), to: nameOf(loop.to), count: loop.max })}`}</li>
          ))}
        </ul>
      ) : null}
      {props.onWorkLinks && !props.embedded ? (
        <button type="button" className="pb-attach" data-work-links-open={pipeline.id} onClick={(event) => props.onWorkLinks!({ kind: "pipeline", id: pipeline.id }, event.currentTarget)}>
          <Link2 className="pb-attach-icon" aria-hidden />
          <span className="pb-attach-label">{t("workLinks.attach")}</span>
          <ChevronRight />
        </button>
      ) : null}
    </section>
  );
}
