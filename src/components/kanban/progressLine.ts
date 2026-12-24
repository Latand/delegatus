import { roleNameById } from "@/components/builderCopy";
import { fmtAgeSeconds } from "@/components/utils";
import type { TFunction } from "@/lib/i18n/core";
import type { TaskProgress } from "@/lib/tasks/types";

/*
 * The agent's estimate of how far a task is, in words
 * (docs/design/card-progress-estimate.md). The card draws a short capsule
 * beside its dot and prints no number; this line is the capsule's accessible
 * value, a fact in the dot's popover and a row of the phone's details.
 */

/** A report older than a day reads «Last agent estimate». */
export const PROGRESS_STALE_MS = 24 * 60 * 60 * 1000;

const NBSP = " ";

/** «Agent estimate ≈65% · 12m ago · builder»: value, age, and who reported it. */
export function progressLine(t: TFunction, progress: TaskProgress, nowMs: number): string {
  const setAt = Date.parse(progress.setAt);
  const ageMs = Math.max(0, nowMs - setAt);
  /* The age never splits («12 хв» / «тому»), and each «·» stays with the word before it: a narrow bubble wraps after the «·», never opens a line with one. */
  const age = fmtAgeSeconds(ageMs / 1000).replace(/ /g, NBSP);
  const by = progress.by;
  const who = by.kind === "operator" ? t("cardState.progress.byOperator") : by.role ? roleNameById(t, by.role) : t("cardState.progress.byAgent");
  return t(ageMs > PROGRESS_STALE_MS ? "cardState.progress.lineStale" : "cardState.progress.line", { value: progress.value, age, who }).replace(/ · /g, `${NBSP}· `);
}
