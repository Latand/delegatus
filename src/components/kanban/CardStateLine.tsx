"use client";

import type { ReactNode } from "react";

import { browserZone, clockText } from "@/components/activity/format";
import { fmtAgeSeconds } from "@/components/utils";
import { useLocale } from "@/lib/i18n";

import { cardCheckLane, cardStateText, type CardState } from "./cardState";

/*
 * The phone task screen's state line (docs/design/calm-task-cards-build.md §5.3):
 * a status dot in the owner's tone, one sentence saying who has the card and
 * what stopped, and its age. Where the card's motion says it best (working, a
 * hold, a pause), the motion line is the sentence. A card on the
 * board says its state in the stage chain (`StageChain.tsx`).
 */

export function CardStateLine({ state, nowMs, motion }: {
  state: CardState;
  nowMs: number;
  /** The card's motion line, drawn when the state has no sentence of its own. */
  motion: ReactNode;
}) {
  const { t, locale } = useLocale();
  const clock = (ms: number) => clockText(ms, locale, browserZone());
  const text = cardStateText(t, state, clock);
  const timed = state.subject.kind === "lane" && state.subject.lane.retryAtMs !== null;
  const age = text && !timed && state.sinceMs !== null ? fmtAgeSeconds(Math.max(0, (nowMs - state.sinceMs) / 1000)) : "";
  const sentence = text ? (
    <span className="card-state-words" data-card-state-text="" data-check-lane={cardCheckLane(state) ?? undefined}>
      {text}
      {age ? <span className="card-state-age"> · {age}</span> : null}
    </span>
  ) : <span className="card-state-words motion" data-card-state-text="">{motion}</span>;
  return (
    <div className="card-state phone" data-card-state={state.owner} data-card-state-subject={state.subject.kind}>
      <span className="card-state-dot" data-owner={state.owner} aria-hidden />
      {sentence}
    </div>
  );
}
