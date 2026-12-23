"use client";

import { ArrowDown, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";

import { browserZone, clockText } from "@/components/activity/format";
import { fmtAgeSeconds } from "@/components/utils";
import { useLocale } from "@/lib/i18n";
import type { TaskPriority } from "@/lib/tasks/types";

import { cardCheckLane, cardStateText, type CardState } from "./cardState";
import { TaskProgressBar, type CardProgress } from "./TaskProgressBar";

/*
 * The phone card's one state line (docs/design/calm-task-cards-build.md §5.3):
 * a status dot in the owner's tone, one sentence saying who has the card and
 * what stopped, and its age. Where the card's motion says it best (working, a
 * hold, a pause), the motion line is the sentence. The card's face is one
 * button, so nothing in the line is a control. The desktop's card says its
 * state in the stage chain (`StageChain.tsx`).
 */

/** High and low only, a status mark with no action: normal draws nothing, and the ⋯ menu is where priority changes. */
export function PriorityMark({ priority }: { priority: TaskPriority }) {
  const { t } = useLocale();
  if (priority === "normal") return null;
  return (
    <span className="prio-mark" role="img" data-priority={priority} aria-label={t(`kanban.priorityMark.${priority}`)} title={t(`kanban.priorityMark.${priority}`)}>
      {priority === "high" ? <ArrowUp aria-hidden /> : <ArrowDown aria-hidden />}
    </span>
  );
}

export function CardStateLine({ state, nowMs, title, motion, priority, spend, progress }: {
  state: CardState;
  nowMs: number;
  /** The card's title, for the estimate's label. */
  title: string;
  /** The card's motion line, drawn when the state has no sentence of its own. */
  motion: ReactNode;
  priority?: TaskPriority;
  /** The task's limit spend marks (TaskSpendMarks), at the line's end before the priority mark. */
  spend?: ReactNode;
  /** The agent's estimate for the task, drawn as a short bar beside the dot; absent when nobody reported one. */
  progress?: CardProgress;
}) {
  const { t, locale } = useLocale();
  const clock = (ms: number) => clockText(ms, locale, browserZone());
  const text = cardStateText(t, state, clock);
  const timed = state.subject.kind === "lane" && state.subject.lane.retryAtMs !== null;
  const age = text && !timed && state.sinceMs !== null ? fmtAgeSeconds(Math.max(0, (nowMs - state.sinceMs) / 1000)) : "";
  const prio = priority ? <PriorityMark priority={priority} /> : null;
  const sentence = text ? (
    <span className="card-state-words" data-card-state-text="" data-check-lane={cardCheckLane(state) ?? undefined}>
      {text}
      {age ? <span className="card-state-age"> · {age}</span> : null}
    </span>
  ) : <span className="card-state-words motion" data-card-state-text="">{motion}</span>;
  return (
    <div className="card-state phone" data-card-state={state.owner} data-card-state-subject={state.subject.kind}>
      <span className="card-state-dot" data-owner={state.owner} aria-hidden />
      {progress ? <TaskProgressBar info={progress} title={title} nowMs={nowMs} /> : null}
      {sentence}
      {spend}
      {prio}
    </div>
  );
}
