"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";

import { progressLine } from "@/components/kanban/progressLine";
import { useThumbs } from "@/components/kanban/CardFacts";
import { cardFace, cardLanes, remoteFace } from "@/components/kanban/cardFace";
import { cardLabel, tokensRoom } from "@/components/kanban/cardLabel";
import { RemoteLine } from "@/components/kanban/CardNotices";
import { cardAnswers, cardState, type CardState } from "@/components/kanban/cardState";
import { MoreGlyph } from "@/components/kanban/kanbanGlyphs";
import type { KanbanCard as KanbanCardModel } from "@/components/kanban/kanbanModel";
import { AskButton, OpenedCard, type CardEditing, type OpenedCardPorts } from "@/components/kanban/OpenedCard";
import type { RemoteAgentView } from "@/components/kanban/RemoteAgents";
import type { RemoteCard } from "@/components/kanban/remoteFeed";
import { pipelineTitle } from "@/components/kanban/PipelineSection";
import { ProgressCapsule, StageChain, StillDot } from "@/components/kanban/StageChain";
import { TaskHoldEditor } from "@/components/kanban/TaskHoldEditor";
import { SpendFlap, SpendTokens, useSpendFlap } from "@/components/kanban/TaskSpendFlap";
import { useTaskSpend } from "@/components/kanban/taskSpendSummaries";
import { PipelineCreationBlock } from "@/components/pipelines/PipelineBlock";
import { useTaskAlbumSummary } from "@/components/taskAlbum/albumSummaries";
import { TaskAlbum } from "@/components/taskAlbum/TaskAlbum";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import { useWorkLinks } from "@/components/workLinks/workLinksContext";
import { useLocale } from "@/lib/i18n";
import type { TaskHold, TaskStatus } from "@/lib/tasks/types";

import { useCardPress } from "./phoneCardPress";
import type { PhoneCardKind } from "./phoneKanbanModel";

/*
 * One card of the phone's board (docs/design/board-rewrite/README.md, "The
 * phone"): the desktop card's own face, chain, spend and opened body, stood up
 * on a screen one column wide. Closed, its one button is «Answer», across the
 * whole card and only while the operator owes one. A tap opens the card in
 * place; a held finger opens its sheet, or lifts it to another column.
 */

export interface PhoneCardPorts extends OpenedCardPorts {
  onToggle: (cardId: string) => void;
  /** Goes where a row that is no task leads: its conversation or its pipeline. */
  onFollow: (cardId: string) => void;
  onSheet: (cardId: string) => void;
  onMove: (cardId: string, to: TaskStatus) => void;
  onAnswer: (card: KanbanCardModel, state: CardState) => void;
  onAsk: (card: KanbanCardModel) => void;
  onSaveHold: (cardId: string, hold: Partial<TaskHold> | null) => void;
  onCancelHold: () => void;
}

export interface PhoneCardProps {
  card: KanbanCardModel;
  kind: PhoneCardKind;
  open: boolean;
  nowMs: number;
  /** The «Needs you» filter keeps the card lit. */
  waits: boolean;
  /** The card's project, on a board that spans several (#2098). */
  projectName: string | null;
  /** An orchestrator stands beside this board to be asked. */
  asks: boolean;
  remote: RemoteCard | null;
  remoteAgents: readonly RemoteAgentView[];
  seatConversationIds: readonly string[];
  /** A held finger has something to offer. */
  hasSheet: boolean;
  holdEditing: boolean;
  ports: PhoneCardPorts;
}

/** The task's texts are edited on its own screen, where the keyboard leaves them room. */
const nothing = () => undefined;
const NO_EDIT: CardEditing = { editing: null, failedEdit: null, incomingEdit: null, onEditDraft: nothing, onCommitEdit: nothing, onCancelEdit: nothing, onRetryEdit: nothing, onDiscardEdit: nothing, onUseTheirs: nothing, onKeepMine: nothing };

const OWN_PRESS = "button, a, input, textarea, select, summary, label, [data-card-still]";

/* Inside a card on the narrowest phone (320 px) and on a common one (375 px). */
const NARROW_PX = 266;
const ROOMY_PX = 320;

export const PhoneCard = memo(function PhoneCard({ card, kind, open, nowMs, waits, projectName, asks, remote, remoteAgents, seatConversationIds, hasSheet, holdEditing, ports }: PhoneCardProps) {
  const { t, locale } = useLocale();
  const { task } = card;
  const ref = useRef<HTMLElement>(null);
  const flap = useSpendFlap(ref);
  const spend = useTaskSpend(task && !remote ? task.id : null);
  const links = useWorkLinks();
  const title = kind === "pipeline" && card.pipelines[0] ? pipelineTitle(t, card.pipelines[0].pipeline) : card.titlePending ? t("kanban.untitled") : card.title;
  /* Only a task has a body to open; a row that is none is its conversation or its pipeline. */
  const opens = kind === "task";
  const press = () => (opens ? ports.onToggle(card.id) : ports.onFollow(card.id));
  const held = useCardPress(
    hasSheet ? () => ports.onSheet(card.id) : null,
    task ? { status: card.status, onDrop: (to) => ports.onMove(card.id, to) } : null,
  );

  const state = cardState(card, nowMs / 1000);
  const words = { t, locale, nowMs, prOf: (id: string) => links.of({ kind: "pipeline", id })?.links.find((link) => link.kind === "pr")?.number ?? null };
  const face = cardFace(words, card, state);
  const { chains, more, finished } = cardLanes(words, card, face);
  const dot = <StillDot doing={face.doing} />;
  const capsule = <ProgressCapsule progress={task?.progress} title={title} nowMs={nowMs} />;
  const lane = state?.subject.kind === "lane" ? state.subject.lane : null;
  const asked = lane?.answer === "question";
  const answer = cardAnswers(state) ? (
    <button type="button" className="bc-answer" data-phone-card-answer={state!.subject.kind} aria-label={t("cardState.answerAria", { title })} onClick={() => ports.onAnswer(card, state!)}>
      {t("cardState.answer")}
    </button>
  ) : null;
  /* The task runs on another machine: the lane that machine sent says how it stands, and nothing is said without one. */
  const away = remote ? remoteFace(words, remote, title) : null;
  const plain = face.line === null || (remote && !answer) ? null : (
    <div className="bc-plain" data-card-line=""><span className="bc-marks">{dot}{capsule}</span><span className="bc-say">{face.line}</span>{answer}</div>
  );
  const several = chains.length > 1;
  const room = spend && !several ? tokensRoom(t, face, spend, locale, chains.length === 0) : null;
  const tokens = spend && task ? <SpendTokens taskId={task.id} summary={spend} flap={flap} place={open || room === null || room > ROOMY_PX ? "foot" : room > NARROW_PX ? "roomy" : "chain"} /> : null;
  const counts = [more ? t("boardCard.moreLanes", { count: more }) : null, finished ? t("boardCard.finishedLanes", { count: finished }) : null].filter(Boolean).join(". ");
  const hex = card.color ? TASK_COLOR_HEX[card.color] : null;

  useEffect(() => {
    if (holdEditing) requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>("[data-hold-editor]")?.scrollIntoView({ block: "center", behavior: "auto" }));
  }, [holdEditing]);

  return (
    <article
      ref={ref}
      className={`phone-card${card.status === "done" ? " done" : ""}${remote ? " remote remote-surface" : ""}`}
      data-phone-card-shell=""
      data-phone-card={card.id}
      data-phone-card-kind={kind}
      data-phone-card-agent={kind === "conversation" ? card.members[0]?.file.path : undefined}
      data-doing={face.doing}
      data-open={open ? "" : undefined}
      data-spending={flap.open ? "" : undefined}
      data-attention={waits ? "needs" : undefined}
      data-color={card.color ?? undefined}
      data-remote={remote?.install}
      style={hex ? ({ "--label": hex } as React.CSSProperties) : undefined}
      aria-label={cardLabel(t, { card, status: card.status, title, folded: !open && opens, host: remote?.host ?? null })}
      {...held}
      onClick={(event) => {
        /* React hands the card the presses of an album it opened over the page. */
        if (event.currentTarget.contains(event.target as Node) && !(event.target as Element).closest(OWN_PRESS)) press();
      }}
    >
      {hex ? <span className="pc-label" aria-hidden /> : null}
      {open && hasSheet ? <button type="button" className="pc-more" data-phone-card-more={card.id} aria-haspopup="dialog" aria-label={t("kanban.cardActions", { title })} onClick={() => ports.onSheet(card.id)}><span><MoreGlyph /></span></button> : null}
      {projectName ? <span className="bc-kicker" data-phone-card-project={card.project}>{projectName}</span> : null}
      {task ? null : <span className="bc-kicker" data-origin={card.origin}>{t(`kanban.origin.${card.origin}`)}</span>}
      <div className="bc-face">
        <h3 className={`bc-title${card.titlePending ? " pending" : ""}`}>
          {card.icon ? <TaskIcon icon={card.icon} title={title} size={14} /> : null}
          <button type="button" className="title-trigger" data-phone-card-title="" aria-expanded={opens ? open : undefined} onClick={press}>{title}</button>
        </h3>
        {open ? null : <>
          {tokens}
          <div className="bc-state">
            {plain}
            {away ? <StageChain lane={away} dot={<StillDot doing={away.doing} />} capsule={answer ? null : capsule} /> : null}
            {remote ? <RemoteLine remote={remote} /> : null}
            {chains.map((one) => {
              const leads = one === face.lane && !plain;
              /* One stage the card's own line has already spoken for adds nothing. */
              if (!several && !one.line && one.places.length < 2) return null;
              return (
                <div key={one.summary.pipeline.id} className="pc-lane" data-phone-card-lane={one.summary.pipeline.id}>
                  {several ? <p className="pc-lane-name">{pipelineTitle(t, one.summary.pipeline)}</p> : null}
                  <StageChain lane={one} dot={leads ? dot : <StillDot doing={one.doing} />} capsule={leads ? capsule : null} answer={leads ? answer : null} />
                </div>
              );
            })}
            {counts ? <p className="bc-others" data-more-lanes={more || undefined}>{counts}</p> : null}
          </div>
          {task ? <CardPictures taskId={task.id} title={title} card={card} filesAvailable={!remote && card.pipelines.length > 0} /> : null}
        </>}
      </div>
      {card.creations?.map((creation) => <PipelineCreationBlock key={creation.id} creation={creation} />)}
      {holdEditing ? <div data-phone-hold-editor={task?.id ?? card.id} data-card-still=""><TaskHoldEditor hold={task?.hold} onSave={(hold) => ports.onSaveHold(card.id, hold)} onCancel={ports.onCancelHold} /></div> : null}
      {open ? <>
        <OpenedCard {...ports} {...NO_EDIT} card={card} title={title} nowMs={nowMs} face={face} words={words} plain={plain} dot={dot} capsule={capsule} answer={answer} asked={asked}
          remote={remote} remoteAgents={remoteAgents} seatConversationIds={seatConversationIds}
          ask={task && asks ? <AskButton card={card} taskId={task.id} title={title} onAsk={() => ports.onAsk(card)} /> : null}
          progress={task?.progress ? progressLine(t, task.progress, nowMs) : null} />
        {tokens}
      </> : null}
      {flap.open && spend && task ? <SpendFlap taskId={task.id} summary={spend} /> : null}
    </article>
  );
});

/** How far ahead of the screen a card asks for its picture. */
const NEAR = "400px 0px";

/** The newest picture and how many there are, one press into the album. The picture is read once the card comes near the screen. */
function CardPictures({ taskId, title, card, filesAvailable }: { taskId: string; title: string; card: KanbanCardModel; filesAvailable: boolean }) {
  const { t } = useLocale();
  const count = useTaskAlbumSummary(taskId)?.count ?? 0;
  const ref = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver !== "function");
  const [album, setAlbum] = useState(false);
  const shown = count > 0;
  useEffect(() => {
    const element = ref.current;
    if (!shown || near || !element) return;
    const watch = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: NEAR });
    watch.observe(element);
    return () => watch.disconnect();
  }, [shown, near]);
  const [picture] = useThumbs(taskId, near ? count : 0, 1);
  const pipelines = useMemo(() => card.pipelines.map((summary) => summary.pipeline), [card.pipelines]);
  const files = useMemo(() => card.members.map((member) => member.file), [card.members]);
  if (!shown && !album) return null;
  return <>
    <button ref={ref} type="button" className="pc-pictures" data-phone-card-pictures={count} aria-label={t("album.buttonAria", { title, count })} onClick={() => setAlbum(true)}>
      <span className="bc-shot">
        {/* eslint-disable-next-line @next/next/no-img-element -- a fenced local file or transcript bytes; next/image serves neither */}
        {picture ? <img src={picture.src} alt="" decoding="async" /> : null}
      </span>
      <span>{t("cardState.images", { count })}</span>
    </button>
    {album ? <TaskAlbum taskId={taskId} title={title} pipelines={pipelines} files={files} filesAvailable={filesAvailable} initialView="images" onClose={() => setAlbum(false)} /> : null}
  </>;
}
