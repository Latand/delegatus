import { ENGINE_NAMES } from "@/components/activity/format";
import type { Locale, TFunction } from "@/lib/i18n";
import { laneStopCause } from "@/lib/pipelines/laneStopCause";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline } from "@/lib/pipelines/types";

/*
 * What a «Needs you» card says on its face and what it keeps under «Details»
 * (docs/design/needs-attention.md §5.1): the reason as one short sentence from
 * the lane's structured state, and the engine's own words, whole, below it.
 */

/** A reset as the card writes it: the hour today, the date and hour otherwise. Unbroken, so it never splits. */
function resetClock(at: number, now: number, locale: Locale): string {
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", {
    ...(today ? {} : { day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(at).replaceAll(" ", " ");
}

/** Why a lane stopped, in plain words. `nowMs` is the list's own clock: a reset already behind it names no time. */
export function laneWaitReason(t: TFunction, locale: Locale, pipeline: Pipeline, nowMs: number): string {
  const cause = laneStopCause(pipeline);
  if (!cause) return t("needs.why.other");
  const engine = cause.engine ? ENGINE_NAMES[cause.engine] ?? cause.engine : "";
  if (cause.kind === "limit" && engine && cause.resetsAtMs !== null && cause.resetsAtMs > nowMs) {
    return t("needs.why.limitUntil", { engine, time: resetClock(cause.resetsAtMs, nowMs, locale) });
  }
  if (cause.kind === "limit" || cause.kind === "no-account" || cause.kind === "auth") {
    return engine ? t(`needs.why.${cause.kind}`, { engine }) : t("needs.why.other");
  }
  return t(`needs.why.${cause.kind}`);
}

/** The engine's own words about the stop, whole: what the lane's detail and its stage's error say, each once. */
export function laneWaitRaw(pipeline: Pipeline): string {
  const detail = pipeline.stateDetail?.trim() ?? "";
  const stageId = pipeline.cursor?.stageId;
  const error = (stageId ? latestAttempt(pipeline, stageId)?.error?.trim() : "") ?? "";
  return [detail, error && !detail.includes(error) ? error : ""].filter(Boolean).join("\n\n");
}
