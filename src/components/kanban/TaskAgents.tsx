"use client";

import { ChevronRight } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { EngineMark } from "@/components/EngineMark";
import { fmtAge } from "@/components/utils";
import { useLocale } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { pipelineTitle } from "./PipelineSection";
import type { LaneFace } from "./cardFace";
import { FullChain, StillDot } from "./StageChain";

/*
 * The agents' part of an opened card: the stage list of each pipeline, the
 * conversations that run outside one, and the way into all of them. It stands
 * apart on purpose: everything it draws comes through its props, so another
 * drawing of the same facts can take its place (docs/design/board-rewrite/
 * README.md, "The agents' part"). Today it is the plain list of variant 1.
 */

/** A conversation of the task that is no stage of a pipeline. */
export interface LooseTalk {
  key: string;
  title: string;
  engine: FileEntry["engine"];
  /** Its state in a word. */
  state: string;
  working: boolean;
  /** It waits for the operator; `state` then says why. */
  asks: boolean;
  /** When the task took it on; null when no record says. */
  startedMs: number | null;
  /** Its last activity; null while it works. */
  endedMs: number | null;
  file: FileEntry;
}

export interface TaskAgentsProps {
  /** The task's pipelines, open ones first. Each carries its stages with every attempt's `startedAt` and `completedAt`. */
  lanes: readonly LaneFace[];
  /** How many of `lanes`, from the start, are still open. */
  open: number;
  talks: readonly LooseTalk[];
  /** Every conversation of the task, those in pipelines and those not loaded included. */
  conversations: number;
  /** The pipeline the card's state is about, with the card's own dot and progress for it. */
  lead: { pipelineId: string; dot: ReactNode; capsule: ReactNode } | null;
  /** What a pipeline asks or offers under its stages: a question's form, a draft's Start. */
  under?: (pipeline: Pipeline) => ReactNode;
  onOpenStage: (pipeline: Pipeline, stage: PipelineStage) => void;
  onOpenTalk: (file: FileEntry) => void;
  onOpenAll: () => void;
}

export function TaskAgents({ lanes, open, talks, conversations, lead, under, onOpenStage, onOpenTalk, onOpenAll }: TaskAgentsProps) {
  const { t } = useLocale();
  const [earlier, setEarlier] = useState(false);
  /* The lane the state is about shows whatever it is; the other finished ones wait behind their count. */
  const shown = lanes.filter((lane, index) => index < open || lane.summary.pipeline.id === lead?.pipelineId || lanes.length === 1);
  const folded = lanes.filter((lane) => !shown.includes(lane));
  const chain = (lane: LaneFace) => {
    const { pipeline } = lane.summary;
    const leads = lead?.pipelineId === pipeline.id;
    return (
      <Fragment key={pipeline.id}>
        {lanes.length > 1 ? <h4 className="bc-lane-title">{pipelineTitle(t, pipeline)}</h4> : null}
        <FullChain lane={lane} dot={leads ? lead.dot : <StillDot doing={lane.doing} />} capsule={leads ? lead.capsule : null} onOpenStage={onOpenStage} />
        {under?.(pipeline)}
      </Fragment>
    );
  };
  if (!lanes.length && !talks.length && !conversations) return null;
  return (
    <section className="bc-agents" data-task-agents="">
      {shown.map(chain)}
      {folded.length ? (
        <button type="button" className="bc-fold" aria-expanded={earlier} data-earlier-lanes={folded.length} onClick={() => setEarlier(!earlier)}>
          {t("boardCard.earlierLanes", { count: folded.length })}<ChevronRight aria-hidden />
        </button>
      ) : null}
      {earlier ? folded.map(chain) : null}
      {talks.length ? (
        <ul className="bc-loose">
          {talks.map((talk) => (
            <li key={talk.key}>
              <button type="button" data-member={talk.file.path} aria-label={t("kanban.openMember", { role: talk.title, state: talk.state })} onClick={() => onOpenTalk(talk.file)}>
                <EngineMark engine={talk.engine} size={12} working={talk.working} />
                <span className="bc-talk">{talk.title}</span>
                <time>{talk.endedMs === null || talk.asks ? talk.state : fmtAge(talk.endedMs / 1000)}</time>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {conversations ? <button type="button" className="bc-talks" data-open-talks={conversations} onClick={onOpenAll}>{t("boardCard.conversations", { count: conversations })}<ChevronRight aria-hidden /></button> : null}
    </section>
  );
}
