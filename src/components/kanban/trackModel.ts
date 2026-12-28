import { laneQuestion } from "@/components/pipelines/laneQuestion";
import { laneMergeText, laneMergeWord } from "@/components/pipelines/pipelineBlockModel";
import type { AttentionFormRef } from "@/lib/attention/routeTypes";
import type { TaskDecision } from "@/lib/decisions/taskDecisions";
import type { Locale, TFunction } from "@/lib/i18n";
import { stageResultLine } from "@/lib/pipelines/answers";
import { laneStopKind } from "@/lib/pipelines/laneStop";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { stageFindingFromText } from "@/lib/pipelines/verdict";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import { conversationFrameRole, type FrameRole } from "@/lib/roleFrames";
import type { FileEntry } from "@/lib/types";
import { laneState, laneStopWhy } from "./cardState";
import { silentRecord, type KanbanCard, type KanbanPipeline } from "./kanbanModel";
import { laneChain, sentBackTo } from "./laneChain";
import { sameName } from "./taskWork";

export type Group = "asks" | "work" | "stands" | "waits" | "new" | "done" | "later";
/** A routed wait belongs to its form, even when several lanes name it. */
export function trackQuestions(card: KanbanCard) {
  const forms: AttentionFormRef[] = [];
  const questions = [];
  const task = card.task;
  const review = task?.prototypeReview;
  if (task && review?.waitingReviewId && !review.elsewhere && prototypeWaitsOnOperator(review, task)) {
    forms.push({ taskId: task.id, reviewId: review.waitingReviewId });
  }
  for (const { pipeline } of card.pipelines) {
    if (pipeline.state !== "needs_decision" && !pipeline.attentionRoute) continue;
    const { owner, route, answer } = laneState(pipeline);
    if (owner !== "you") continue;
    const form = route?.form;
    if (form && !forms.some(row => row.reviewId === form.reviewId)) forms.push(form);
    const question = answer === "question" && laneQuestion(pipeline);
    if (question) questions.push(question);
  }
  return { forms, questions };
}

export function groupOf(card: KanbanCard, today: number): Group {
  const { forms, questions } = trackQuestions(card);
  if (forms.length || questions.length) return "asks";
  switch (card.motion.key) {
    case "needs-you": return "asks";
    case "working": return "work";
    case "stopped": return "stands";
    case "waiting": return card.motion.reason === "paused" ? "stands" : "waits";
    case "not-started": return "new";
    case "done": return card.task?.doneAt && Date.parse(card.task.doneAt) >= today ? "done" : "later";
  }
}

export function groupTracks(cards: readonly KanbanCard[], today: number, opened?: string) {
  const groups: Record<Group, KanbanCard[]> = { asks: [], work: [], stands: [], waits: [], new: [], done: [], later: [] };
  for (const card of cards) if (card.id !== opened) groups[groupOf(card, today)].push(card);
  // Start with the largest crew. Within each size put the last changed task first.
  const size = (card: KanbanCard) => Math.max(card.working, card.pipelines.filter(({ pipeline }) => pipeline.state === "running").length);
  groups.work.sort((a, b) => size(b) - size(a) || b.updatedAtMs - a.updatedAtMs);
  groups.done.sort((a, b) => Date.parse(b.task!.doneAt!) - Date.parse(a.task!.doneAt!));
  return groups;
}

export function duration(t: TFunction, start: string | null | undefined, now: number) {
  if (!start || !Number.isFinite(Date.parse(start))) return null;
  const min = Math.max(1, Math.round((now - Date.parse(start)) / 60000));
  return (min >= 1440 ? t("boardCard.days", { count: Math.floor(min / 1440) })
    : min >= 60 ? t("tracks.hours", { count: Math.floor(min / 60) })
    : t("tracks.minutes", { count: min })).replace(" ", "\u00a0");
}

export const titleOf = (card: KanbanCard) => card.task?.name || card.title;
export function laneName(card: KanbanCard, lane: Pipeline) {
  const name = lane.name || lane.task;
  return !name || sameName(name, titleOf(card)) || sameName(name, card.title) ? null : name;
}

export function headline(card: KanbanCard) {
  const summary = card.task?.summary;
  if (!summary || card.pipelines.some(({ pipeline }) => pipeline.closedAt && Date.parse(pipeline.closedAt) > Date.parse(summary.updatedAt))) return null;
  return summary.headline;
}

export function queueLine(t: TFunction, card: KanbanCard, group: Group) {
  const task = card.task;
  if (group === "asks") {
    const { forms: [form], questions: [question] } = trackQuestions(card);
    const review = task?.prototypeReview;
    if (form && form.reviewId === review?.waitingReviewId)
      return { line: review.firstQuestion ?? review.title, since: review.createdAt };
    if (form) return { line: t("cardState.you.plain") };
    return { line: question?.text ?? task?.hold?.note, since: question?.askedAt ?? task?.hold?.since };
  }
  if (group !== "stands") return {};
  const ended = card.pipelines.flatMap(lane => lane.pipeline.runs.flatMap(run => run.attempts.map(a => a.completedAt))).filter((at): at is string => !!at).sort().at(-1);
  const since = card.motion.since ?? task?.hold?.since ?? ended;
  if (task?.hold?.note) return { line: task.hold.note, since };
  for (const { pipeline } of card.pipelines) {
    const stop = laneStopKind(pipeline);
    if (!stop) continue;
    if (stop.kind === "review") {
      const review = pipeline.runs.find(run => run.stageId === stop.stageId);
      const count = review?.attempts.filter(a => !a.historical && sentBackTo(pipeline, review.stageId, a.n)).length;
      if (count) return { line: t("tracks.returns", { count }), since };
    }
    return { line: laneStopWhy(t, pipeline, stop, true), since };
  }
  const key = card.motion.reason === "silent" ? "quiet" : card.motion.reason === "paused" ? "paused" : "unknown";
  return { line: t(`tracks.${key}`), since };
}

export function trackLaneState(t: TFunction, pipeline: Pipeline, now: number, locale: Locale) {
  const merge = laneMergeWord(pipeline);
  if (merge) return { state: merge, text: merge === "merged" ? t("tracks.merged") : laneMergeText(t, pipeline, now, locale) };
  const state = pipeline.state === "completed" ? "passed" : pipeline.state === "paused" ? "paused"
    : laneStopKind(pipeline) || pipeline.state === "closed" ? "stopped" : "run";
  return { state, text: t(`tracks.${state}`) };
}

export function decisionWords(t: TFunction, row: TaskDecision) {
  const who = row.author === "operator" ? t("tracks.you")
    : row.author === "member" ? (row.kind === "form" && row.memberName) || t("externalRelay.answers.role.member")
    : t(`tracks.${row.author}`);
  const choice = row.choice || (row.kind === "form"
    ? row.outcome === "rejected" ? t("proto.rejected")
      : row.outcome === "skipped" || row.outcome === "form-skipped" ? t("decisions.answered.skipped")
      : row.comment
    : row.answer);
  return { who, choice };
}

export interface Agent {
  key: string;
  role: FrameRole;
  engine?: string;
  part?: string | null;
  doing: string;
  age: string | null;
  idle?: boolean;
}

export function crew(t: TFunction, card: KanbanCard, now: number) {
  const agents: Agent[] = [];
  for (const lane of [...card.pipelines].sort((a, b) => {
    const start = (lane: KanbanPipeline) => lane.views.get(lane.pipeline.cursor?.stageId ?? "")?.attempt?.startedAt ?? lane.pipeline.createdAt;
    return Number(a.pipeline.state === "paused") - Number(b.pipeline.state === "paused") || start(a).localeCompare(start(b));
  })) {
    const p = lane.pipeline;
    const part = laneName(card, p);
    if (p.state === "paused") {
      const age = duration(t, p.pausedAt, now);
      agents.push({ key: p.id, idle: true, role: "neutral", part, age: null, doing: age ? t("tracks.pausedFor", { time: age }) : t("tracks.paused") });
      continue;
    }
    if (p.state !== "running" && p.state !== "provisioning") continue;
    const stage = p.stages.find(s => s.id === p.cursor?.stageId);
    const attempt = stage && lane.views.get(stage.id)?.attempt;
    const who = attempt?.effectiveRole ?? stage?.effectiveRole;
    const role = who?.roleId ?? "neutral";
    agents.push({ key: p.id, part, role, engine: who?.engine, age: duration(t, attempt?.startedAt, now), doing: stage?.doing || t(`tracks.doing.${role}`) });
  }
  for (const { file, key, working, stage } of card.members) {
    if (!working || stage) continue;
    const role = conversationFrameRole({ file });
    agents.push({ key, role, engine: file.engine, age: null, doing: t(`tracks.doing.${role}`) });
  }
  return agents;
}

export interface Step {
  key: string;
  stage: PipelineStage;
  attempt: PipelineStageAttempt | null;
  role: FrameRole;
  name: string;
  /** `asks` waits for an answer now; `asked` got one and went on in a later attempt. */
  state: "ahead" | "run" | "back" | "passed" | "skipped" | "failed" | "silent" | "paused" | "asks" | "asked";
  age: string | null;
  quiet: string | null;
  result: string | null;
  findings: string[];
}

/** Keep each attempt in time order. Only the unfinished pass path follows it.
 * A repair returns to the review even when the chain puts that review behind the cursor. */
export function trackSteps(t: TFunction, lane: KanbanPipeline, files: readonly FileEntry[], now: number): Step[] {
  const { pipeline } = lane;
  const question = laneQuestion(pipeline);
  const steps: Step[] = [];
  const make = (stage: PipelineStage, attempt: PipelineStageAttempt | null): Step => {
    const role = (attempt?.effectiveRole ?? stage.effectiveRole).roleId ?? "neutral";
    const repair = lane.chips.some(chip => chip.stage.id === stage.id && chip.branch);
    const live = attempt && !attempt.completedAt && pipeline.cursor?.stageId === stage.id;
    const file = live && pipeline.state === "running" && files.find(one => one.path === attempt.agentPath || !!one.conversationId && one.conversationId === attempt.conversationId);
    const since = file && silentRecord(file, now / 1000);
    const state = !attempt ? "ahead" : live ? pipeline.state === "paused" ? "paused" : since ? "silent" : "run"
      : sentBackTo(pipeline, stage.id, attempt.n) ? "back"
      : attempt.state === "needs_decision" && attempt.verdict?.status === "needs_decision" ? attempt.n === question?.attempt && stage.id === question.stage.id ? "asks" : "asked"
      : attempt.state === "passed" || attempt.state === "skipped" ? attempt.state : "failed";
    return {
      key: `${pipeline.id}:${stage.id}:${attempt?.n ?? "ahead"}`, stage, attempt, state, role,
      name: repair ? t("tracks.repair") : t(`tracks.role.${role}`),
      age: duration(t, attempt?.startedAt, attempt?.completedAt ? Date.parse(attempt.completedAt) : now),
      quiet: since ? duration(t, new Date(since).toISOString(), now) : null,
      result: stageResultLine(attempt) ?? (live ? stage.doing || t(`tracks.doing.${role}`) : null),
      findings: (attempt?.verdict?.findings ?? []).map(finding => stageFindingFromText(finding).text),
    };
  };
  for (const { stageId, attempts } of pipeline.runs) {
    const stage = pipeline.stages.find(s => s.id === stageId);
    if (stage) for (const a of attempts) if (!a.historical) steps.push(make(stage, a));
  }
  steps.sort((a, b) => (a.attempt?.startedAt ?? "").localeCompare(b.attempt?.startedAt ?? ""));
  const current = pipeline.cursor?.stageId;
  const repair = lane.chips.find(c => c.stage.id === current && c.branch);
  const ahead = new Set<string>();
  if (repair?.stage.next) ahead.add(repair.stage.next);
  /* The stage under the cursor already stands in the row while its attempt runs or waits for an answer. */
  const here = steps.some(s => s.stage.id === current && (!s.attempt?.completedAt || s.state === "asks"));
  for (const { chip, at } of laneChain(lane)) {
    if (chip && at !== "past" && !(chip.stage.id === current && here)) ahead.add(chip.stage.id);
  }
  for (const id of ahead) {
    const stage = pipeline.stages.find(s => s.id === id);
    if (stage) steps.push(make(stage, null));
  }
  return steps;
}
