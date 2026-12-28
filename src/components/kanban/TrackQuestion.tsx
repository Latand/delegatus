"use client";

import type { CSSProperties, ReactNode } from "react";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { useOperatorDecisions } from "@/components/decisions/useOperatorDecisions";
import { DecisionQuestions, selectPrototypeAnswer } from "@/components/prototypeReview/DecisionQuestions";
import { initialDraft, saveDecisionDraft, useStoredDecisionDraft } from "@/components/prototypeReview/decisionDrafts";
import type { LaneQuestion } from "@/components/pipelines/laneQuestion";
import { useLaneAnswer } from "@/components/pipelines/LaneQuestionForm";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { openPrototypeReview } from "@/hooks/usePrototypeReview";
import type { AttentionFormRef } from "@/lib/attention/routeTypes";
import { useLocale } from "@/lib/i18n";
import { normalizePrototypeAnswers } from "@/lib/prototypeReview/questions";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";
import type { FrameRole } from "@/lib/roleFrames";
import { formAnswerTarget } from "./cardState";
import type { KanbanCard } from "./kanbanModel";
import { duration, titleOf } from "./trackModel";

/** The agent that asks, its words in a bubble, and how long it waits. */
function Asks({ role, phone, since, tooltip, children }: { role: FrameRole; phone: boolean; since: string | null; tooltip?: string; children: ReactNode }) {
  return <header title={tooltip}>
    <RoleAvatar role={role} size={phone ? 44 : 52} />
    {children}{since && <time>{since}</time>}
  </header>;
}
/** A longer question is set as reading text: at the size of a heading it would fill the panel. */
const longText = (text: string) => text.length > 160 || undefined;

function Form({ round, read, card, now, phone, fallback }: {
  fallback: ReactNode;
  round: OperatorDecisionView; read: ReturnType<typeof useOperatorDecisions>; card: KanbanCard; now: number; phone: boolean;
}) {
  const { t } = useLocale();
  const questions = round.questions ?? [];
  const draft = useStoredDecisionDraft(round) ?? initialDraft(round);
  const { answers, comment } = draft;
  const first = questions[0];
  const single = questions.length === 1;
  const select = (id: string, value: number | "other" | "skip") =>
    saveDecisionDraft(round, { ...draft, reject: false, answers: selectPrototypeAnswer(questions, answers, id, value) });
  const stage = card.pipelines.find(lane => lane.pipeline.id === round.source.pipelineId)?.pipeline.stages.find(s => s.id === round.source.stageId);
  let valid = true;
  try { normalizePrototypeAnswers(questions, answers, comment); } catch { valid = false; }
  const pictures = single && first && !first.multiple && first.options.length === round.variants.length && first.options.length <= 2
    && round.variants.every((v, index) => v.number === index + 1 && v.frames[0]?.image.available && v.frames[0].image.url);
  if (!first || draft.reject || round.nativeAssociationState) return fallback;
  return <form className="op-ask" onSubmit={event => {
    event.preventDefault();
    if (valid) void read.answer(round.id, { chosen: draft.chosen, answers, comment }, round);
  }}>
    <Asks role={stage?.effectiveRole.roleId ?? "neutral"} phone={phone} since={duration(t, round.createdAt, now)}>
      <h2 className="cb-says" data-long={longText(single ? first.text : round.title)}>{single ? first.text : round.title}</h2>
    </Asks>
    <div className="op-options" data-images={pictures || undefined} style={{ "--n": pictures ? first.options.length : 1 } as CSSProperties}>
      {pictures && round.variants.map((variant, index) =>
        <button key={variant.number} type="button" className="op-option" style={{ gridColumn: variant.number }}
          data-chosen={answers[0]?.options.includes(index) || undefined} aria-label={variant.name} onClick={() => select(first.id, index)}>
          <img src={variant.frames[0]!.image.url!} alt={variant.name} />
        </button>)}
      <div className="op-rows"><DecisionQuestions questions={questions} answers={answers} open boxed={false} heading={!single} onSelect={select} /></div>
    </div>
    {round.variants.length > 0 && !pictures && fallback}
    <div className="op-send">
      <input placeholder={t("tracks.own")} aria-label={t("tracks.own")} value={comment}
        onChange={event => saveDecisionDraft(round, { ...draft, comment: event.target.value })} />
      <button type="submit" className="op-main" disabled={!valid}>{t("tracks.answer")}</button>
    </div>
    {read.error?.reviewId === round.id && <p role="alert">{read.error.message}</p>}
  </form>;
}

export function TrackQuestion({ card, form, now, phone }: { card: KanbanCard; form: AttentionFormRef; now: number; phone: boolean }) {
  const { t } = useLocale();
  const read = useOperatorDecisions(card.project, true);
  const round = read.decisions?.find(r => r.id === form.reviewId && r.taskId === form.taskId && !r.decision);
  const fallback = card.task && card.task.prototypeReview?.waitingReviewId === form.reviewId
    ? <CardPrototypeButton task={card.task} title={titleOf(card)} />
    : <button type="button" className="op-main" onClick={() => openPrototypeReview(formAnswerTarget({ kind: "form", title: null, ...form }, card.project))}>{t("tracks.answer")}</button>;
  if (!round) return read.failed ? fallback : null;
  return <Form key={round.id} round={round} read={read} card={card} now={now} phone={phone} fallback={fallback} />;
}

/** The question a stage stopped on. The answer goes to the stage itself, by the same guarded request as everywhere else. */
export function StageQuestion({ question, now, phone }: { question: LaneQuestion; now: number; phone: boolean }) {
  const { t } = useLocale();
  const role = question.stage.effectiveRole.roleId ?? "neutral";
  const answer = useLaneAnswer(question, t(`tracks.role.${role}`));
  const { status } = answer;
  return <section {...answer.root} className="op-ask">
    <Asks role={role} phone={phone} since={duration(t, question.askedAt, now)} tooltip={answer.tooltip}>
      <h2 className="cb-says" data-lane-question-text="" data-long={longText(question.text)}>{question.text}</h2>
    </Asks>
    {!answer.sent && <div className="op-send">
      <textarea {...answer.field} rows={1} placeholder={t("tracks.own")} aria-label={t("tracks.own")} />
      {answer.resend
        ? <button type="button" className="op-main" data-lane-question-resend="" onClick={() => void answer.send()}>{t("laneQuestion.resend")}</button>
        : <button type="button" className="op-main" data-lane-question-send="" disabled={!answer.canSend} aria-busy={answer.sending || answer.reading} onClick={() => void answer.send()}>{t(answer.sending ? "laneQuestion.sending" : "tracks.answer")}</button>}
    </div>}
    {status && <p role={status.tone === "text-danger" ? "alert" : "status"} data-lane-question-note={answer.note} title={status.title} className={`op-note ${status.tone}`}>{status.line}</p>}
    {!answer.sent && answer.stale && <button type="button" className="op-plain" data-lane-question-refresh="" onClick={answer.refresh}>{t("laneQuestion.refresh")}</button>}
  </section>;
}
