"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import { stageHeld } from "@/lib/pipelines/laneStanding";
import { stageResultLine } from "@/lib/pipelines/answers";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import type { TaskProgress } from "@/lib/tasks/types";
import { attemptStateLabel, stageNames } from "@/components/pipelines/pipelineModel";

import { haltName, spanText, type CardDoing, type LaneFace } from "./cardFace";
import { identityTitle } from "./identityMarks";
import type { ChainPlace } from "./laneChain";
import { modelGlyphKind, type GlyphMotion } from "./modelGlyph";
import { StageGlyph } from "./StageGlyph";
import { stageIdentity } from "./stageIdentity";
import { stageDraftable } from "./stagesModel";
import { placeStatePopover } from "./statePopover";
import { progressLine } from "./TaskProgressBar";

/*
 * The stage chain (docs/design/board-rewrite/README.md): the lane's stages in
 * order, the card's dot at the place the lane has reached and the state written
 * there. One list draws both forms, and the card's own width picks one through
 * a container query: lying down on a wide card, standing up on a narrow one,
 * with what is behind folded into a count. The desktop card and the phone's
 * share these pieces; the phone passes no handlers and gets plain text.
 */

/** 8 px in the state's tone; at most three short facts by hover, focus or a press. */
export function StateDot({ doing, title, facts }: { doing: CardDoing; title: string; facts: readonly string[] }) {
  const { t } = useLocale();
  const ref = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const pressed = useRef(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (open && ref.current && pop.current) placeStatePopover(ref.current, pop.current); }, [open, facts]);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <span
      ref={ref}
      className="bc-dot"
      data-doing={doing}
      data-state-dot=""
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={`${t("cardState.dotAria", { title })}: ${facts.join(". ")}`}
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setOpen(true); }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") setOpen(false); }}
      onPointerDown={() => { pressed.current = true; }}
      onFocus={() => { if (!pressed.current) setOpen(true); }}
      onBlur={() => { pressed.current = false; setOpen(false); }}
      onClick={(event) => { event.stopPropagation(); pressed.current = false; setOpen((value) => !value); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); }
        else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); setOpen((value) => !value); }
      }}
    >
      {open ? <span ref={pop} className="bc-dot-pop" role="tooltip" data-state-pop="">{facts.map((fact, index) => <span key={index}>{fact}</span>)}</span> : null}
    </span>
  );
}

/** The dot with nothing to press: a lane that is not the one the card's state is about, and the phone's face. */
export const StillDot = ({ doing }: { doing: CardDoing }) => <span className="bc-dot" data-doing={doing} aria-hidden />;

/** How far the task is by the agents' estimate: 28 px, right beside the state. The number is in the dot's popover. */
export function ProgressCapsule({ progress, title, nowMs }: { progress: TaskProgress | null | undefined; title: string; nowMs: number }) {
  const { t } = useLocale();
  if (!progress) return null;
  return (
    <span className="bc-capsule" data-progress-capsule="" role="progressbar" aria-label={t("cardState.progress.aria", { title })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.value} aria-valuetext={progressLine(t, progress, nowMs)}>
      <span style={{ width: `${progress.value}%` }} />
    </span>
  );
}

/** A place the lane does not stand at: a tick, a cross or a dash behind it, a ring ahead. */
function PlaceNode({ place }: { place: Pick<ChainPlace, "at" | "end"> }) {
  const { t } = useLocale();
  if (place.at !== "past" || !place.end) return <span className="bc-node" data-node="ahead" aria-hidden />;
  return (
    <svg className="bc-node" data-node={place.end} viewBox="0 0 12 12" role="img" aria-label={t(`boardCard.end.${place.end}`)}>
      <path d={place.end === "passed" ? "m2.6 6.4 2.4 2.4 4.6-5" : place.end === "failed" ? "m3.2 3.2 5.6 5.6m0-5.6-5.6 5.6" : "M3 6h6"} />
    </svg>
  );
}

const LIVE = new Set(["spawning", "running", "reviewing", "committing"]);

export interface ChainPorts {
  /** Opens the stage's conversation, or its first message before it has one. Absent, the names are text. */
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
}

/** The place's bold name, with the model that runs it. Only a stage at work glows. */
function PlaceName({ place, pipeline, name, onOpenStage }: { place: ChainPlace; pipeline: Pipeline; name: string } & ChainPorts) {
  const { t } = useLocale();
  if (!place.chip) return <span className="bc-name">{name}</span>;
  const { stage, state } = place.chip;
  const model = stageIdentity(pipeline, stage);
  /* The model in words, its effort, where the stage runs, and what its next attempt runs on when that differs. */
  const runs = identityTitle(t, model);
  const works = place.at === "here" && LIVE.has(state) && !stageHeld(pipeline, state);
  const held = stageHeld(pipeline, state);
  /* A stage behind the lane still turns when its agent is at work again; the one that has just finished does not. */
  const again = place.at === "past" && pipeline.cursor?.stageId !== stage.id;
  const motion: GlyphMotion = place.at === "ahead" || held ? "waiting" : works || again ? place.chip.motion : "still";
  /* The place's own node says the state, so a model with no mark of its own gets none. */
  const mark = modelGlyphKind(model.engine, model.model) && <StageGlyph state={place.at === "ahead" || held ? "pending" : state} model={model} fallback="mark" badge={false} motion={motion} />;
  /* A stage opens the conversation of its latest attempt, or its first message while it has none; one still starting has neither. */
  const attempt = latestAttempt(pipeline, stage.id);
  const opens = attempt ? Boolean(attempt.agentPath || attempt.conversationId) : stageDraftable(pipeline, stage.id);
  if (!onOpenStage || !opens) return <span className="bc-name" data-stage={stage.id} data-stage-live={works ? "" : undefined} title={runs}>{mark}{name}</span>;
  return (
    <button type="button" className="bc-name" data-stage={stage.id} data-stage-live={works ? "" : undefined} aria-label={t("boardCard.stageAria", { stage: name })} title={runs} onClick={() => onOpenStage(pipeline, stage)}>
      {mark}{name}
    </button>
  );
}

/* A lying chain needs a line's room for every name. The need is estimated from
   the names once and met by a container query, so a column that changes its
   width changes the form with no render. */
const CHAIN_ROOMS = [420, 500, 580, 680, 800] as const;
const NAME_PX = 6.5;
const HERE_PX = 7.6;
const PLACE_PX = 31;

/** The narrowest card, among the widths the stylesheet knows, on which these places lie in one line; null where they always stand. */
export function chainRoom(places: ReadonlyArray<{ name: string; here: boolean }>): number | null {
  const need = places.reduce((sum, { name, here }) => sum + PLACE_PX + name.length * (here ? HERE_PX : NAME_PX) + (here ? 40 : 0), 24);
  return CHAIN_ROOMS.find((room) => room >= need) ?? null;
}

export function StageChain({ lane, dot, capsule, answer, onOpenStage }: {
  lane: LaneFace;
  /** The card's dot; it stands on the place the lane has reached. */
  dot: ReactNode;
  capsule?: ReactNode;
  answer?: ReactNode;
} & ChainPorts) {
  const { t } = useLocale();
  const { pipeline } = lane.summary;
  const names = stageNames(t, pipeline);
  const nameOf = (place: ChainPlace) => (place.chip ? names.get(place.chip.stage.id) ?? place.chip.stage.id : haltName(t, place));
  const { places } = lane;
  const here = places.findIndex((place) => place.at === "here");
  const past = places.filter((place) => place.at === "past");
  const ahead = places.filter((place) => place.at === "ahead");
  const ended = here < 0;
  const room = chainRoom(places.map((place) => ({ name: nameOf(place), here: place.at === "here" })));
  const folded = ended ? t("boardCard.stages", { count: past.length }) : past.length === 1 ? nameOf(past[0]!) : t("boardCard.passed", { count: past.length });
  const failed = past.some((place) => place.end === "failed");
  return (
    <ol className="bc-chain" aria-label={t("boardCard.chain")} data-chain={pipeline.id} data-room={room ?? undefined} data-ended={ended ? "" : undefined} data-more={ahead.length ? "" : undefined}
      style={{ "--bc-tracks": [...places.map((place) => (place.at === "here" ? "minmax(0, 1fr)" : "auto")), ...(ended ? ["minmax(0, 1fr)"] : [])].join(" "), "--bc-from": ended ? 1 : here + 1 } as React.CSSProperties}>
      {past.length ? <li className="bc-tall" data-at="past"><PlaceNode place={{ at: "past", end: failed && past.length === 1 ? "failed" : "passed" }} /><span className="bc-name">{folded}</span></li> : null}
      {places.map((place, index) => (
        <li key={place.key} className={place.at === "here" ? undefined : "bc-long"} data-at={place.at} data-halt={place.halt ?? undefined} data-last={index === places.length - 1 ? "" : undefined}>
          <span className="bc-line">{place.at === "here" ? dot : <PlaceNode place={place} />}</span>
          <span className="bc-head"><PlaceName place={place} pipeline={pipeline} name={nameOf(place)} onOpenStage={onOpenStage} />{place.at === "here" ? capsule : null}</span>
        </li>
      ))}
      {ended || lane.line || answer ? <li className="bc-under" data-chain-line="">
        {ended ? dot : null}
        <span className="bc-say">{lane.line}</span>
        {answer}
      </li> : null}
      {ahead.length ? <li className="bc-tall" data-at="ahead"><PlaceNode place={{ at: "ahead", end: null }} /><span className="bc-name">{ahead.map(nameOf).join(", ")}</span></li> : null}
    </ol>
  );
}

/** The opened card's chain: every stage on a line of its own with what it left behind and how long it took. */
export function FullChain({ lane, dot, capsule, onOpenStage }: { lane: LaneFace; dot: ReactNode; capsule?: ReactNode } & ChainPorts) {
  const { t, locale } = useLocale();
  const { pipeline } = lane.summary;
  const names = stageNames(t, pipeline);
  const took = useCallback((stageId: string) => {
    const attempt = latestAttempt(pipeline, stageId);
    const from = Date.parse(attempt?.startedAt ?? "");
    const to = Date.parse(attempt?.completedAt ?? "");
    return Number.isFinite(from) && Number.isFinite(to) && to >= from ? spanText({ t, locale }, to - from) : "";
  }, [pipeline, t, locale]);
  const ended = !lane.places.some((place) => place.at === "here");
  return (
    <ol className="bc-full" aria-label={t("boardCard.chain")} data-full-chain={pipeline.id}>
      {lane.places.map((place) => {
        const stageId = place.chip?.stage.id;
        const attempt = stageId ? latestAttempt(pipeline, stageId) : null;
        const result = place.at === "past" ? stageResultLine(attempt) ?? (place.end === "passed" ? "" : attempt ? attemptStateLabel(t, attempt.state) : "") : "";
        return (
          <li key={place.key} data-at={place.at} data-halt={place.halt ?? undefined}>
            {place.at === "here" ? dot : <PlaceNode place={place} />}
            <PlaceName place={place} pipeline={pipeline} name={stageId ? names.get(stageId) ?? stageId : haltName(t, place)} onOpenStage={onOpenStage} />
            {place.at === "here" ? <span className="bc-say">{capsule}<span>{lane.line}</span></span> : <span className="bc-result">{result}</span>}
            <span className="bc-took">{place.at === "past" && stageId ? took(stageId) : ""}</span>
          </li>
        );
      })}
      {ended ? <li data-at="end">{dot}<span className="bc-say bc-end">{lane.line}</span></li> : null}
    </ol>
  );
}
