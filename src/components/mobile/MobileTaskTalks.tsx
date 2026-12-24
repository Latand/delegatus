"use client";

import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo } from "react";

import { cardFace, type FaceWords } from "@/components/kanban/cardFace";
import { cardState } from "@/components/kanban/cardState";
import { talkName, talkPlace, taskWork, type Talk, type TaskWork } from "@/components/kanban/taskWork";
import { TaskWorkList } from "@/components/kanban/TaskWorkList";
import { useLocale } from "@/lib/i18n";

import { MobileSheet } from "./MobileSheet";
import { cardOfTask, usePhoneBoardModel, type PhoneBoardInput, type TaskMutations } from "./usePhoneBoard";

/*
 * The task's other conversations over the one on the phone's full screen
 * (docs/design/board-rewrite/README.md, "The opened card"): ‹ and › walk the
 * task's list in the order its opened card draws it, and the count between
 * them opens that list in a sheet. The card is the board's own model of the
 * task, so the two say the same.
 */

/** What the phone's board reads, for the one card of the conversation's task. */
export interface TaskTalksBoard { input: PhoneBoardInput; mutations: TaskMutations }

interface TalksProps {
  board: TaskTalksBoard;
  taskId: string;
  /** The conversation on screen, by its identity. */
  current: string;
  onOpen: (talk: Talk) => void;
}

function useTaskTalks({ board, taskId }: Pick<TalksProps, "board" | "taskId">): { title: string; words: FaceWords; work: TaskWork; lead: string | null } | null {
  const { t, locale } = useLocale();
  const { model, modelNow } = usePhoneBoardModel(board.input, board.mutations);
  const card = useMemo(() => cardOfTask(model, taskId), [model, taskId]);
  return useMemo(() => {
    if (!card) return null;
    const words = { t, locale, nowMs: modelNow * 1000 };
    const lead = cardFace(words, card, cardState(card, modelNow)).lane;
    return { title: card.titlePending ? t("kanban.untitled") : card.title, words, work: taskWork(words, card, lead), lead: lead?.summary.pipeline.id ?? null };
  }, [card, t, locale, modelNow]);
}

function Neighbour({ talk, back, onOpen }: { talk: Talk | null; back: boolean; onOpen: (talk: Talk) => void }) {
  const { t } = useLocale();
  return (
    <button type="button" className="tt-step" data-talk-step={back ? "previous" : "next"} disabled={!talk} aria-label={talk ? t(back ? "taskWork.previous" : "taskWork.following", { name: talkName(talk) }) : t(back ? "taskWork.noneBefore" : "taskWork.noneAfter")} onClick={() => talk && onOpen(talk)}>
      {back ? <ChevronLeft aria-hidden /> : null}<span>{talk ? <>{talk.role}{talk.round ? <small>{talk.round}</small> : null}</> : null}</span>{back ? null : <ChevronRight aria-hidden />}
    </button>
  );
}

/** Under the bar: the run on screen over its place in the list, between its neighbours. A task with one conversation has none. */
export function TaskTalksStrip({ onOpenList, ...props }: TalksProps & { onOpenList: () => void }) {
  const { t } = useLocale();
  const talks = useTaskTalks(props);
  const place = talks ? talkPlace(talks.work, props.current) : null;
  if (!talks || !place || place.count < 2) return null;
  return (
    <nav className="tt-strip" data-task-talks={props.taskId} aria-label={t("taskWork.list")}>
      <Neighbour talk={place.previous} back onOpen={props.onOpen} />
      <button type="button" className="tt-all" data-talk-place="" aria-haspopup="dialog" onClick={onOpenList}>
        <b>{place.talk.role}{place.talk.round ? <small>{place.talk.round}</small> : null}</b>
        <span>{t("taskWork.of", { n: place.n, count: place.count })}<ChevronDown aria-hidden /></span>
      </button>
      <Neighbour talk={place.next} back={false} onOpen={props.onOpen} />
    </nav>
  );
}

export function TaskTalksSheet({ onClose, ...props }: TalksProps & { onClose: () => void }) {
  const { t } = useLocale();
  const talks = useTaskTalks(props);
  return (
    <MobileSheet name="talks" title={talks?.title ?? t("taskWork.list")} wholeTitle onClose={onClose}>
      {talks ? <div className="wk-sheet"><TaskWorkList work={talks.work} words={talks.words} layout="sheet" title={talks.title} lead={talks.lead} current={props.current} onOpenTalk={props.onOpen} /></div> : null}
    </MobileSheet>
  );
}
