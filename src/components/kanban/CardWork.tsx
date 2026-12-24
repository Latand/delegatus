"use client";

import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";

import type { CardFace, FaceWords } from "./cardFace";
import { pipelineTitle } from "./PipelineSection";
import { StageChain, StillDot } from "./StageChain";
import { sameName, type ClosedWork } from "./taskWork";
import { WorkingTalk } from "./TaskWorkList";

/*
 * The state of a closed card (docs/design/board-rewrite/README.md): a chain
 * for every pipeline that is not over, under its name where the card holds
 * several things and the name is not the title over again, then the conversations at work outside one, at most three in
 * all, and one line of counts for what is left out and what is over. The
 * desktop's card and the phone's draw this.
 */

export function CardWork({ work, face, words, title, dot, capsule, answer, line, away, onOpenStage }: {
  work: ClosedWork;
  face: CardFace;
  words: FaceWords;
  title: string;
  dot: ReactNode;
  capsule: ReactNode;
  answer: ReactNode;
  /** The card's own state line, where no chain tells it. */
  line: ReactNode;
  /** The task runs on another machine: what that machine sent, under the line. */
  away: ReactNode;
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
}) {
  const { t } = useLocale();
  const { chains, now, several, told, left, finished } = work;
  const over = [finished.pipelines ? t("taskWork.pipelines", { count: finished.pipelines }) : null, finished.talks ? t("boardCard.conversations", { count: finished.talks }) : null].filter((part): part is string => part !== null);
  const what = over.length > 1 ? t("taskWork.and", { a: over[0]!, b: over[1]! }) : over[0];
  /* A conversation that ended without finishing is over, and it is never counted as finished. */
  const ended = what ? [t("taskWork.finished", { what }), finished.failed ? t("taskWork.unfinished", { count: finished.failed }) : null].filter(Boolean).join(", ")
    : finished.failed ? t("taskWork.notFinished", { what: t("boardCard.conversations", { count: finished.failed }) }) : null;
  const counts = [left ? t("taskWork.moreOpen", { count: left }) : null, ended].filter(Boolean).join(". ");
  return (
    <div className="bc-state">
      {told ? null : line}
      {away}
      {chains.map((lane) => {
        const leads = lane === face.lane && !line;
        /* One stage the card's own line has already spoken for adds nothing. */
        if (!several && !lane.line && lane.places.length < 2) return null;
        const name = pipelineTitle(t, lane.summary.pipeline);
        return (
          <div key={lane.summary.pipeline.id} className="wk-lane" data-card-lane={lane.summary.pipeline.id}>
            {several && !sameName(name, title) ? <p className="wk-lane-name">{name}</p> : null}
            <StageChain lane={lane} dot={leads ? dot : <StillDot doing={lane.doing} />} capsule={leads ? capsule : null} answer={leads ? answer : null} onOpenStage={onOpenStage} />
          </div>
        );
      })}
      {now.length ? <div className="wk-now-rows">{now.map((talk, index) => (
        <WorkingTalk key={talk.key} talk={talk.subject === title ? { ...talk, subject: null } : talk} words={words} dot={told && index === 0 ? dot : null} />
      ))}</div> : null}
      {counts ? <p className="bc-others" data-more-lanes={left || undefined}>{counts}</p> : null}
    </div>
  );
}
