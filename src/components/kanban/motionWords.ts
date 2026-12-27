import type { Locale, TFunction } from "@/lib/i18n";
import type { TaskMotion } from "@/lib/tasks/motion";

/** A card's motion in one phrase, with a hold's reason in its place: the
    board card's state line and the phone's motion line both say it. A task not
    started or done has no motion to name. */
export function motionLabel(t: TFunction, locale: Locale, motion: TaskMotion, working: number, taskTitle?: string): string {
  const hold = typeof motion.reason === "object" ? motion.reason : null;
  const date = hold?.until ? new Date(hold.until).toLocaleString(locale === "uk" ? "uk-UA" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  if (hold) return t(`kanban.hold.${hold.kind}`, { note: hold.note, ref: taskTitle ?? hold.ref?.match(/\/(?:pull|issues)\/(\d+)/)?.[1] ?? hold.ref ?? "?", date });
  if (typeof motion.reason === "string") return t(`kanban.motion.${motion.reason}`);
  if (motion.key === "not-started" || motion.key === "done") return "";
  return motion.key === "working" && working ? t("kanban.motion.workingN", { count: working }) : t(`kanban.motion.${motion.key}`);
}
