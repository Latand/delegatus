"use client";

import type { CSSProperties } from "react";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { useOperatorDecisions } from "@/components/decisions/useOperatorDecisions";
import { DecisionQuestions, selectPrototypeAnswer } from "@/components/prototypeReview/DecisionQuestions";
import { initialDraft, saveDecisionDraft, useStoredDecisionDraft } from "@/components/prototypeReview/decisionDrafts";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { useLocale } from "@/lib/i18n";
import { normalizePrototypeAnswers } from "@/lib/prototypeReview/questions";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";
import type { KanbanCard } from "./kanbanModel";
import { duration, titleOf } from "./trackModel";

function Form({ round, read, card, now, phone }: {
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
  if (!first || draft.reject || round.nativeAssociationState) return <CardPrototypeButton task={card.task!} title={titleOf(card)} />;
  return <form className="op-ask" onSubmit={event => {
    event.preventDefault();
    if (valid) void read.answer(round.id, { chosen: draft.chosen, answers, comment }, round);
  }}>
    <header>
      <RoleAvatar role={stage?.effectiveRole.roleId ?? "neutral"} size={phone ? 44 : 52} />
      <h2 className="cb-says">{single ? first.text : round.title}</h2><time>{duration(t, round.createdAt, now)}</time>
    </header>
    <div className="op-options" data-images={pictures || undefined} style={{ "--n": pictures ? first.options.length : 1 } as CSSProperties}>
      {pictures && round.variants.map((variant, index) =>
        <button key={variant.number} type="button" className="op-option" style={{ gridColumn: variant.number }}
          data-chosen={answers[0]?.options.includes(index) || undefined} aria-label={variant.name} onClick={() => select(first.id, index)}>
          <img src={variant.frames[0]!.image.url!} alt={variant.name} />
        </button>)}
      <div className="op-rows"><DecisionQuestions questions={questions} answers={answers} open boxed={false} heading={!single} onSelect={select} /></div>
    </div>
    {round.variants.length > 0 && !pictures && <CardPrototypeButton task={card.task!} title={titleOf(card)} />}
    <div className="op-send">
      <input placeholder={t("tracks.own")} aria-label={t("tracks.own")} value={comment}
        onFocus={() => { if (single && first.other && !answers[0]?.other) select(first.id, "other"); }}
        onChange={event => saveDecisionDraft(round, { ...draft, comment: event.target.value })} />
      <button type="submit" className="op-main" disabled={!valid}>{t("tracks.answer")}</button>
    </div>
    {read.error?.reviewId === round.id && <p role="alert">{read.error.message}</p>}
  </form>;
}

export function TrackQuestion({ card, now, phone }: { card: KanbanCard; now: number; phone: boolean }) {
  const read = useOperatorDecisions(card.project, true);
  const round = read.decisions?.find(r => r.id === card.task?.prototypeReview?.waitingReviewId && r.taskId === card.task.id && !r.decision);
  if (!round) return read.failed && card.task ? <CardPrototypeButton task={card.task} title={titleOf(card)} /> : null;
  return <Form key={round.id} round={round} read={read} card={card} now={now} phone={phone} />;
}
