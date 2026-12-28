import { clearedByText, needLabel } from "@/components/attention/decision";
import { clockText } from "@/components/activity/format";
import { cardStatus } from "@/components/cardStatus";
import { cardStatusText } from "@/components/CardStatusBadge";
import { cardCheckLane, cardState, cardStateText, laneState, type CardState } from "@/components/kanban/cardState";
import type { KanbanPipeline, KanbanStageChip } from "@/components/kanban/kanbanModel";
import { modelGlyphKind } from "@/components/kanban/modelGlyph";
import { motionParts } from "@/components/kanban/motionText";
import { stageIdentity } from "@/components/kanban/stageIdentity";
import { taskStepsText } from "@/components/kanban/TaskStepsLine";
import {
  blockAgeSeconds, cardChain, cardChainLevels, cardWaitsForCpu, laneMergeText, loopArcs, mergeHoldText, pipelineEnded, pipelineMovedAtMs, pipelineNeedsYou, pipelineProgress, pipelineReason, pipelineTitle,
  type ChainItem,
} from "@/components/pipelines/pipelineBlockModel";
import { pipelineStateLabel, stageChipLabel, stageNames } from "@/components/pipelines/pipelineModel";
import { prototypeButtonState } from "@/components/prototypeReview/prototypeReviewStore";
import { humanizeDuration } from "@/components/turnDuration";
import { fileModelLabel, fmtAgeWith } from "@/components/utils";
import type { FilesWorkLinks } from "@/lib/forge/workLinks";
import type { Locale, TFunction } from "@/lib/i18n";
import { currentProviderWait } from "@/lib/pipelines/stageChip";
import type { PipelineStage } from "@/lib/pipelines/types";
import { prototypeReviewSummary } from "@/lib/prototypeReview/model";
import { waitingForWorker } from "@/lib/state/workerPolicy";
import { parseCpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import { formatDue, isOverdue } from "@/lib/tasks/helpers";
import { displayTaskIcon } from "@/lib/tasks/taskIconSuggest";
import type { FileEntry } from "@/lib/types";

import { BADGE_LABEL } from "./mobileBoardModel";
import { agentsWords, ageText, answerState, askAge, askDetail, cardShell, othersText } from "./phoneCardParts";
import type { PhoneCard } from "./phoneKanbanModel";

/*
 * The rows of a card the phone draws before its dashboard arrives
 * (docs/design/board-cold-load-summary.md). The short answer carries each
 * row as nested boxes that wear the drawn card's own classes and words, and
 * the shell paints the words as bars. The browser then wraps and clamps them
 * exactly as it does the card's, so the card that replaces this one keeps its
 * top, its height and its title in place.
 *
 * What a later, separate read adds to a card (a linked machine's lane, the
 * task's limit spend) is not known here and is left out.
 */

export interface FirstBox {
  /** The classes the drawn card gives this element. */
  c?: string;
  /** Words, painted as a bar. */
  t?: string;
  b?: FirstBox[];
  /** An icon's fixed box, in pixels. */
  w?: number;
  h?: number;
  /** Data attributes its styles read. */
  d?: Record<`data-${string}`, string>;
}

export interface FirstCardRows {
  title: string;
  icon: boolean;
  badges: FirstBox[];
  rows: FirstBox[];
  face: string;
  frame: string | null;
  dismiss: boolean;
  foot: FirstBox[];
}

const LINE = "flex min-w-0 items-center gap-[5px] text-label tabular-nums";
const icon = (size: number): FirstBox => ({ w: size, h: size });

/** One pill of the chain, with everything that adds to its width. */
function pill(t: TFunction, summary: KanbanPipeline, chip: KanbanStageChip, name: string): FirstBox {
  const identity = chip.stage.effectiveRole ? stageIdentity(summary.pipeline, chip.stage) : null;
  const arc = loopArcs(summary).findLast((entry) => entry.loop.from.id === chip.stage.id);
  return {
    c: "pb-pill",
    b: [
      icon(identity && modelGlyphKind(identity.engine, identity.model) ? 14 : 12),
      { c: "pb-name", t: chip.branch ? t("kanban.branch", { stage: name }) : name },
      ...(chip.rounds ? [{ c: "ccircle", t: String(chip.rounds) }] : []),
      ...(arc && arc.state !== "rest" ? [{ c: "pret", b: [{ t: "↺" }, { t: `${arc.loop.fired}/${arc.loop.max}` }] }] : []),
      ...(identity?.next ? [{ c: "pnext marked", b: [icon(10), icon(14)] }] : []),
      ...(identity?.place ? [{ c: "iplace", b: [icon(12), { t: t(identity.place.movedLocal ? "kanban.identity.placeLocal" : "kanban.identity.placeCloud") }] }] : []),
    ],
  };
}

/** The card's pipeline line. The drawn card measures which fold of the chain
    fits; here the last fold it would try beside the age wraps the age and the
    PR to a second line where that fold does not fit, which is when the drawn
    card does the same. */
function laneRow(t: TFunction, locale: Locale, summary: KanbanPipeline, { nowMs, aside, reasonLine, links }: { nowMs: number; aside: string | null; reasonLine: boolean; links: FilesWorkLinks["pipelines"][string] | undefined }): FirstBox {
  const { pipeline } = summary;
  const names = stageNames(t, pipeline);
  const nameOf = (stage: PipelineStage) => names.get(stage.id) ?? stageChipLabel(t, stage);
  const moved = pipelineMovedAtMs(pipeline);
  const age = moved === null ? "" : humanizeDuration(blockAgeSeconds((nowMs - moved) / 1000), locale);
  const grow: FirstBox = { c: "pb-grow" };
  const lead = links?.links.find((link) => link.kind === "pr") ?? links?.links[0];
  const tail: FirstBox[] = lead
    ? [{ c: "wl-text pb-pr", b: [icon(12), { t: `#${lead.number}` }, ...(links!.links.length > 1 ? [{ c: "wl-rest", t: t("workLinks.more", { count: links!.links.length - 1 }) }] : [])] }]
    : links?.noPr ? [{ c: "wl-text wl-nopr pb-pr", t: t("workLinks.noPr") }] : [];
  const root = (rows: FirstBox[]): FirstBox => ({ c: "pblock", d: { "data-density": "card", ...(pipeline.mergeHeldBy ? { "data-merge-held": "" } : {}) }, b: rows });
  const asideBox: FirstBox[] = aside ? [{ c: "pb-aside", t: aside }] : [];
  if (pipelineEnded(pipeline)) {
    const words = [pipelineStateLabel(t, pipeline.state), laneMergeText(t, pipeline, nowMs, locale), age].filter(Boolean).join(" · ");
    return root([
      { c: "pb-line ended", b: [{ c: "pb-ended", b: [icon(12), { t: words }] }, grow, ...tail] },
      ...(aside ? [{ c: "pb-line sub", b: [grow, ...asideBox] }] : []),
    ]);
  }
  const cpuWaiting = waitingForWorker(pipeline) || Boolean(parseCpuQueueDetail(pipeline.stateDetail));
  const reason = reasonLine ? pipelineReason(t, pipeline, nameOf, nowMs) : null;
  const word = pipelineNeedsYou(pipeline) || laneState(pipeline).owner === "seat" || pipeline.state === "running" ? null : pipelineStateLabel(t, pipeline.state);
  const hold = cpuWaiting ? null : mergeHoldText(t, pipeline.mergeHeldBy);
  const reasonBox: FirstBox[] = reason ? [{ c: "pb-reason", t: [reason, hold, pipeline.provisioningStep ? null : age].filter(Boolean).join(" · ") }] : [];
  const second = aside ? [{ c: `pb-line ${reason ? "reason" : "sub"}`, b: [...reasonBox, grow, ...asideBox] }] : reasonBox;
  if (cpuWaiting) {
    const providerReason = currentProviderWait(pipeline)?.condition.kind === "transient" && !pipeline.mergeHeldBy ? pipelineReason(t, pipeline, nameOf, nowMs) : null;
    return root([{ c: "pb-line sub", b: [{ c: "min-w-0 [overflow-wrap:anywhere]", t: providerReason ?? pipelineProgress(t, summary, nameOf) }, grow, ...tail] }, ...second]);
  }
  const levels = cardChainLevels(cardChain(summary), currentProviderWait(pipeline) ? pipeline.cursor?.stageId : undefined);
  const items = levels[Math.max(0, levels.length - 2)] ?? [];
  const step = (item: ChainItem, index: number): FirstBox => ({
    c: "pb-step",
    b: [
      ...(index ? [{ c: "pb-arrow", t: "→" }] : []),
      item.kind === "stage" ? pill(t, summary, item.chip, nameOf(item.chip.stage))
        : item.kind === "passed" ? { c: "pb-pill fold", b: [icon(12), { c: "pb-name", t: String(item.n) }] }
          : { c: "pb-pill more", b: [{ c: "pb-name", t: `+${item.n}` }] },
    ],
  });
  const beside: FirstBox[] = [...(reason ? [] : [{ c: "pb-age", t: [word, hold, age].filter(Boolean).join(" · ") }]), grow, ...tail];
  return root([
    { c: "pb-line flex-wrap gap-y-[2px]!", b: [{ c: "pb-pills fold flex-none! max-w-full", b: items.map(step) }, { c: "flex min-w-0 max-w-full flex-[1_0_auto] items-center gap-1.5", b: beside }] },
    ...second,
  ]);
}

/** Who has the card, on the line the drawn card gives it. */
function stateRow(t: TFunction, locale: Locale, state: CardState, motion: FirstBox | null, progress: boolean, nowMs: number): FirstBox {
  const text = cardStateText(t, state, (ms) => clockText(ms, locale, "UTC"));
  const timed = state.subject.kind === "lane" && state.subject.lane.retryAtMs !== null;
  const age = text && !timed && state.sinceMs !== null ? fmtAgeWith(t, Math.max(0, (nowMs - state.sinceMs) / 1000)) : "";
  const checkLane = cardCheckLane(state);
  return {
    c: "card-state phone",
    d: { "data-card-state": state.owner },
    b: [
      { c: "card-state-dot" },
      ...(progress ? [{ c: "task-progress" }] : []),
      text
        ? { c: "card-state-words", ...(checkLane ? { d: { "data-check-lane": "" } } : {}), b: [{ t: text }, ...(age ? [{ c: "card-state-age", t: ` · ${age}` }] : [])] }
        : { c: "card-state-words motion", b: motion ? [motion] : [] },
    ],
  };
}

function statusBadge(t: TFunction, file: FileEntry, nowMs: number): FirstBox[] {
  const status = cardStatus(file, nowMs);
  if (!status) return [];
  if (status.kind === "running") return [{ c: "inline-block h-2 w-2 shrink-0 self-center rounded-full bg-sunken" }];
  const { word, detail } = cardStatusText(t, status);
  return [{
    c: "inline-flex min-w-0 max-w-full overflow-hidden items-center gap-[0.35em] rounded-full border px-[0.6em] py-[0.15em] font-bold text-caption",
    b: [{ c: "shrink-0 uppercase tracking-wide", t: word }, ...(detail ? [{ c: "min-w-0 truncate tabular-nums", t: detail }] : [])],
  }];
}

function needBadge(t: TFunction, item: PhoneCard): FirstBox[] {
  const { need } = item;
  if (need?.kind === "pipeline") return [{ c: "pstate-chip mt-px min-w-0 truncate", t: needLabel(t, need.reason) }];
  if (!need?.state.badge) return [];
  return [{ c: "mt-px inline-flex h-5 shrink-0 items-center rounded-full bg-sunken px-[7px] text-caption font-semibold leading-none", t: t(BADGE_LABEL[need.state.badge]) }];
}

function agentRow(t: TFunction, file: FileEntry | null, words: readonly (string | null)[]): FirstBox {
  const model = file ? fileModelLabel(file) : null;
  return { c: LINE, b: [...(file ? [icon(16)] : []), { c: "min-w-0 truncate", t: [model, ...words].filter(Boolean).join(" · ") }] };
}

/** `MobileKanban`'s card, read into boxes in the same order. `now` is epoch seconds. */
export function firstPhoneCardRows(t: TFunction, locale: Locale, item: PhoneCard, now: number, workLinks: FilesWorkLinks | undefined): FirstCardRows {
  const { card } = item;
  const nowMs = now * 1000;
  const isTask = item.kind === "task";
  const task = isTask ? card.task : null;
  const loose = item.kind === "conversation" || item.kind === "flow";
  const title = item.kind === "pipeline" && item.shown ? pipelineTitle(t, item.shown.pipeline) : card.title;
  const state = isTask ? cardState(card, now) : null;
  const activity = loose && item.firstAgent?.agentActivity ? item.firstAgent : null;
  const words = activity ? null : motionParts(t, locale, {
    finding: card.task?.finding, motion: card.motion, working: card.working, nowMs,
    workerWaitShown: !loose && !!item.shown && waitingForWorker(item.shown.pipeline),
    laneShown: Boolean(!state && item.shown && !loose), taskTitle: card.holdTarget?.title, cpuWaiting: cardWaitsForCpu(card.pipelines, card.working),
  });
  const motion: FirstBox | null = words ? { c: "motion-line text-label leading-snug [overflow-wrap:anywhere]", t: words.text } : null;
  const rows: FirstBox[] = [];
  if (state) rows.push(stateRow(t, locale, state, motion, Boolean(task?.progress), nowMs));
  else if (motion) rows.push(motion);

  const due = task?.dueAt && task.dueTz ? formatDue(task.dueAt, task.dueTz, locale) : "";
  const images = task?.attachments?.length ?? 0;
  if (due || images) {
    const overdue = due && isOverdue(task!.dueAt!, nowMs) ? ` · ${t("cardState.overdue")}` : "";
    rows.push({ c: "card-meta-line", b: [{ c: "task-meta", b: [...(due ? [{ c: `task-due${overdue ? " overdue" : ""}`, t: `⏰ ${due}${overdue}` }] : []), ...(images ? [{ c: "task-images", t: `📎 ${images}` }] : [])] }] });
  }
  if (card.stepSummary) rows.push({ c: "task-steps-line block text-label leading-snug [overflow-wrap:anywhere]", t: taskStepsText(t, card.stepSummary) });
  if (task?.note) {
    rows.push({ c: "task-status-note flex min-w-0 items-start gap-2 text-caption font-normal", b: [
      { c: "min-w-0 flex-1 [overflow-wrap:anywhere] line-clamp-2", t: task.note.text.slice(0, 600) },
      { c: "shrink-0 whitespace-nowrap", t: fmtAgeWith(t, Math.max(0, (nowMs - Date.parse(task.note.updatedAt)) / 1000)) },
    ] });
  }
  if (item.shown && !loose) {
    rows.push(laneRow(t, locale, item.shown, { nowMs, aside: othersText(t, item), reasonLine: !state || Boolean(item.shown.pipeline.provisioningStep), links: workLinks?.pipelines[item.shown.pipeline.id] }));
  }
  const asker = item.need?.kind === "conversation" ? item.need.member.file : null;
  if (loose) {
    const file = asker ?? item.firstAgent;
    const at = card.lastAgentWorkAtMs || (file ? file.mtime * 1000 : 0);
    rows.push(agentRow(t, file, [askDetail(item), t("mobile2.kanban.notOnTask"), askAge(t, item, locale) ?? (at > 0 ? ageText(t, at, nowMs, locale) : null)]));
  } else if (asker) rows.push(agentRow(t, asker, [askDetail(item), askAge(t, item, locale)]));
  const agents = agentsWords(t, item, nowMs, false, locale);
  if (agents) rows.push({ c: LINE, t: [agents.working ? t("mobile2.kanban.working", { count: agents.working }) : null, agents.word, agents.age].filter(Boolean).join(" · ") });
  if (item.cleared) {
    const seconds = now - item.cleared.at;
    rows.push({ c: "min-w-0 truncate text-label", t: t("needs.cleared", { who: clearedByText(t, item.cleared.by), age: seconds < 60 ? t("kanban.justNow") : humanizeDuration(blockAgeSeconds(seconds), locale) }) });
  }

  const dismiss = item.reasons.length > 0;
  const undo = !dismiss && Boolean(item.cleared);
  const review = Boolean(task && prototypeButtonState(task.prototypeReview ?? prototypeReviewSummary(task.prototypeReviews ?? []), new Set()));
  const answer = answerState(item, state) !== null;
  const button: FirstBox = { c: "flex justify-end px-1 pb-1", b: [{ c: "h-11" }] };
  return {
    title,
    icon: isTask && displayTaskIcon(card.icon, card.title).source !== "default",
    badges: [
      ...(isTask && card.priority !== "normal" ? [{ c: "mt-[calc((1.25em-14px)/2)] shrink-0 text-body", ...icon(14) }] : []),
      ...(activity ? statusBadge(t, activity, nowMs) : []),
      ...(state?.subject.kind === "fault" ? [] : needBadge(t, item)),
    ],
    rows,
    ...cardShell({ item, dismiss, undo, review, answer, remote: false }),
    dismiss,
    foot: [
      ...(undo ? [button] : []),
      ...(review ? [button] : []),
      ...(answer ? [{ c: "px-1 pb-1", b: [{ c: "flex min-h-11 w-full items-center justify-center rounded-[12px] border border-border px-3 text-ui font-semibold", t: t("cardState.answer") }] }] : []),
    ],
  };
}
