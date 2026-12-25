import type { TFunction } from "@/lib/i18n";

import type { ProjectFleet } from "./fleet";

/** An age in words for a sentence: «5 хв», «3 год», «6 д». Null when nothing is known. */
export function ageWords(t: TFunction, since: number, now: number): string | null {
  if (!Number.isFinite(since) || since <= 0) return null;
  const minutes = Math.max(1, Math.round((now - since) / 60));
  if (minutes < 60) return t("nav.ageMinutes", { n: minutes });
  if (minutes < 1_440) return t("nav.ageHours", { n: Math.round(minutes / 60) });
  return t("nav.ageDays", { n: Math.round(minutes / 1_440) });
}

/**
 * What a dot says about a project, in one short line: the questions and the
 * working agents, or, where nobody works, the stopped work and the last activity.
 */
export function projectStateLine(t: TFunction, fleet: ProjectFleet, latest: number, now: number): string {
  const { forms, working, stopped } = fleet;
  if (forms && working) return t("nav.joined", { first: t("nav.formsWait", { count: forms }), second: t("nav.agentsWorkingAfter", { count: working }) });
  if (working) return t("nav.agentsWorking", { count: working });
  if (forms) return t("nav.formsWaitForYou", { count: forms });
  const age = ageWords(t, latest, now);
  if (stopped) return age ? t("nav.joined", { first: t("nav.tasksStopped", { count: stopped }), second: t("nav.lastActiveAfter", { age }) }) : t("nav.tasksStopped", { count: stopped });
  return age ? t("nav.lastActive", { age }) : t("nav.neverActive");
}
