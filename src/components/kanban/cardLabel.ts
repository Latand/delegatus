import { compact } from "@/components/activity/tokenParts";
import { needLabel } from "@/components/attention/decision";
import type { NeedReason } from "@/components/attention/needReason";
import { stageNames } from "@/components/pipelines/pipelineModel";
import type { TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import type { Locale, TFunction } from "@/lib/i18n";
import type { TaskStatus } from "@/lib/tasks/types";

import { haltName, type CardFace } from "./cardFace";
import type { KanbanCard } from "./kanbanModel";

/*
 * What the desktop card and the phone's work out from their words alone: the
 * name a screen reader gives the card, and the room its spend needs beside
 * the chain. Pure.
 */

/** The card's reason, for its label: the oldest one's, and how many more there are. */
function reasonsText(t: TFunction, reasons: readonly NeedReason[]): string {
  const first = needLabel(t, reasons[0]!);
  return reasons.length > 1 ? `${first} ${t("needs.more", { count: reasons.length - 1 })}` : first;
}

/** The card's own accessible name: its title, its column, and what a glance at it tells. */
export function cardLabel(t: TFunction, { card, status, title, folded, host }: {
  card: KanbanCard;
  status: TaskStatus;
  title: string;
  folded: boolean;
  /** The machine that runs the task, when it is another one. */
  host: string | null;
}): string {
  /* A card that waits with no reason of its own waits on its prototype review. */
  const reasons = card.reasons.length ? reasonsText(t, card.reasons) : !card.needsYou ? "" : t(card.task?.prototypeReview?.asks === "questions" ? "proto.notice.questions" : "proto.notice.ready");
  return [
    title, t(`kanban.status.${status}`), card.working ? t("kanban.activityWorking", { count: card.working }) : "", reasons,
    card.priority === "high" || card.priority === "low" ? t(`kanban.priorityMark.${card.priority}`) : "",
    folded ? t("kanban.collapsed") : "", host ? t("kanban.remote.hint", { host }) : "", card.holdsSeat ? t("kanban.staysOnBoard") : "",
  ].filter(Boolean).join(", ");
}

const CHAR_PX = 6.6;

/** The width the tokens need to stand beside the chain's first line, from the words of both, so nothing is measured; null where they have a line of their own. With `beside` they may share the card's one plain line too. */
export function tokensRoom(t: TFunction, face: CardFace, spend: TaskSpendSummary, locale: Locale, beside = false): number | null {
  const tokens = spend.providers.reduce((sum, provider) => sum + 26 + compact(provider.tokens, locale).length * CHAR_PX, 0);
  if (beside && face.line) return 18 + 50 + face.line.length * CHAR_PX * 1.1 + tokens;
  if (!face.lane || face.line) return null;
  const { places, summary } = face.lane;
  const past = places.filter((place) => place.at === "past");
  const here = places.find((place) => place.at === "here");
  const names = stageNames(t, summary.pipeline);
  const nameOf = (place: (typeof places)[number]) => (place.chip ? names.get(place.chip.stage.id) ?? place.chip.stage.id : haltName(t, place));
  const first = !here ? t("boardCard.stages", { count: past.length }) : past.length > 1 ? t("boardCard.passed", { count: past.length }) : nameOf(past[0] ?? here);
  return 18 + first.length * CHAR_PX + (past.length ? 0 : 60) + tokens;
}
