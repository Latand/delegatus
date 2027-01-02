import { cardAnswers, type CardState } from "@/components/kanban/cardState";
import { blockAgeSeconds, cardWaitsForCpu } from "@/components/pipelines/pipelineBlockModel";
import { humanizeDuration } from "@/components/turnDuration";
import type { Locale, TFunction } from "@/lib/i18n";

import type { PhoneCard } from "./phoneKanbanModel";

/*
 * What a phone card is made of, read twice: by the card itself
 * (`MobileKanban`) and by the row outline the first answer carries
 * (`firstPhoneCardRows`), so the card a phone draws first already has the
 * height of the one that replaces it. Pure: no hooks, and every age takes the
 * caller's locale, because the outline is written in a worker.
 */

export const CARD = "flex w-full min-h-14 flex-col gap-1.5 rounded-[12px] bg-card px-3 py-2.5 text-left shadow-1 active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
/* A card with a Dismiss beside its body, or an Undo or review button under it:
   the frame holds both, so the card's own button and the control never overlap
   (#699). */
export const FRAME = "flex w-full min-w-0 items-stretch rounded-[12px] bg-card shadow-1";
export const BODY = "flex min-h-14 min-w-0 flex-1 flex-col gap-1.5 rounded-[12px] py-2.5 pl-3 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
export const QUIET = "bg-quiet shadow-none ring-1 ring-inset ring-border";
export const EDGE: Record<"warning" | "danger", string> = {
  warning: "shadow-[inset_3px_0_0_var(--color-warning),var(--shadow-1)]",
  danger: "shadow-[inset_3px_0_0_var(--color-danger),var(--shadow-1)]",
};
export const BADGE_TONE: Record<"warning" | "danger", string> = {
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
};

/** An age on a card, with a unit (§3.4: "4m", "1h 5m"); a day or more reads
    in days, as a task that has waited since yesterday does. */
export function cardAge(t: TFunction, seconds: number, locale?: Locale): string {
  const total = Math.max(0, seconds);
  if (total >= 86_400) return t("mobile2.kanban.ageDays", { count: Math.floor(total / 86_400) });
  return humanizeDuration(blockAgeSeconds(total), locale);
}

export function ageText(t: TFunction, ms: number, nowMs: number, locale?: Locale): string {
  return cardAge(t, (nowMs - ms) / 1000, locale);
}

/** What a conversation that asks says besides its badge: its question when
    it wrote one, else nothing — the badge already says the reason, once
    (P2-8). */
export function askDetail(item: PhoneCard): string | null {
  if (item.need?.kind !== "conversation") return null;
  const file = item.need.member.file;
  /* An agent that asked in prose ("Asks you"): the sentence that asks. */
  const asked = item.need.state.badge === "ask" ? file.operatorAsk?.gist?.trim() : null;
  return file.pendingQuestion?.questions?.[0]?.question?.trim() || asked || null;
}

/** How long the conversation has asked, with a unit. */
export function askAge(t: TFunction, item: PhoneCard, locale?: Locale): string | null {
  if (item.need?.kind !== "conversation" || item.need.state.seconds === null) return null;
  return cardAge(t, item.need.state.seconds, locale);
}

export function othersText(t: TFunction, item: PhoneCard): string | null {
  const parts = [
    item.others.needs ? t("mobile2.kanban.othersNeeds", { count: item.others.needs }) : null,
    item.others.running ? t("mobile2.kanban.othersRunning", { count: item.others.running }) : null,
    item.others.paused ? t("mobile2.kanban.othersPaused", { count: item.others.paused }) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** The agents line's words: what agents do that the pipeline line does not
    already say (§3.4), or null when the line is not drawn. */
export function agentsWords(t: TFunction, item: PhoneCard, nowMs: number, remote: boolean, locale?: Locale): { working: number; word: string | null; age: string | null } | null {
  const agents = item.agents;
  if (!agents) return null;
  /* A synced task has no local agents by design: the peer runs them, and its
     lane above says so. The word "no agents yet" would contradict that lane,
     so a remote card keeps the working count and the age and drops the word
     (the desktop card does the same). */
  /* The motion line already says "Working · N" for these agents, so the
     count word would repeat the same fact; it stays when some agents idle. */
  const loose = item.kind === "conversation" || item.kind === "flow";
  const motionCountsAgents = !(loose && item.firstAgent?.agentActivity) && item.card.motion.key === "working"
    && item.card.working > 0 && !cardWaitsForCpu(item.card.pipelines, item.card.working) && agents.conversations <= item.card.working;
  const word = agents.conversations ? (motionCountsAgents ? null : t("mobile2.kanban.agents", { count: agents.conversations })) : remote ? null : t("mobile2.kanban.noAgents");
  const showWorking = agents.working > 0 && item.card.motion.key !== "working";
  const at = agents.atMs > 0 ? ageText(t, agents.atMs, nowMs, locale) : null;
  if (!showWorking && !word && !at) return null;
  return { working: showWorking ? agents.working : 0, word, age: at && !agents.worked ? t("kanban.editedAge", { age: at }) : at };
}

/** The state «Answer» acts on, when the card offers it. A task's waiting
    review round is answered on its own review row. */
export function answerState(item: PhoneCard, state: CardState | null): CardState | null {
  return item.kind === "task" && state && cardAnswers(state) && !(state.subject.kind === "form" && item.waitsOnPrototype) ? state : null;
}

/** The classes of the card's face, and of the frame around it when a control
    sits beside or under it (§3.4, #699). */
export function cardShell({ item, dismiss, undo, review, answer, remote }: { item: PhoneCard; dismiss: boolean; undo: boolean; review: boolean; answer: boolean; remote: boolean }): { face: string; frame: string | null } {
  const quiet = item.kind === "task" && item.finished && !item.need;
  const tone = `${quiet ? QUIET : ""} ${item.edge ? EDGE[item.edge] : ""}${remote ? " remote-surface" : ""}`;
  if (!dismiss && !undo && !review && !answer) return { face: `${CARD} ${tone}`, frame: null };
  return {
    face: `${BODY}${dismiss ? "" : " pr-3"}${review || undo ? " pb-1" : ""}`,
    frame: `${FRAME} ${review || answer || undo ? "flex-col" : ""} ${tone}`,
  };
}
