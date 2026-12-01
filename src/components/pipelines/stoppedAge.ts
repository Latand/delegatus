import { timelineDuration } from "@/lib/board/taskTimelineView";
import type { Locale, TFunction } from "@/lib/i18n";
import { laneStoppedSinceMs } from "@/lib/pipelines/laneMovement";
import type { Pipeline } from "@/lib/pipelines/types";

/** «stopped 3d»: how long a lane has stood, in the Gantt's duration words. */
export function stoppedForText(t: TFunction, locale: Locale, sinceMs: number, nowMs: number): string {
  return t("lanes.stoppedFor", { duration: timelineDuration(Math.max(0, nowMs - sinceMs), locale, t) });
}

/** The words for the stopped lanes among a task's: one lane's own age, or how
    many stand and the longest of them. Null when none stands. */
export function stoppedLanesText(t: TFunction, locale: Locale, pipelines: readonly Pipeline[], nowMs: number): string | null {
  const stopped = pipelines.map(laneStoppedSinceMs).filter((since): since is number => since !== null);
  if (!stopped.length) return null;
  const oldest = Math.min(...stopped);
  return stopped.length === 1 ? stoppedForText(t, locale, oldest, nowMs)
    : t("lanes.stoppedForMany", { count: stopped.length, duration: timelineDuration(Math.max(0, nowMs - oldest), locale, t) });
}
