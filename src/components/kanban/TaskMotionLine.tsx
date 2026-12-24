"use client";

import { useLocale } from "@/lib/i18n";
import type { TaskMotion } from "@/lib/tasks/motion";
import { fmtAgeSeconds } from "@/components/utils";

import { motionLabel } from "./motionWords";

/** Why the task stands where it does, on the phone's task screen. */
export function TaskMotionLine({ motion, working, nowMs, taskTitle, onOpenTask, referenceUrl, cpuWaiting = false }: { motion: TaskMotion; working: number; nowMs: number; taskTitle?: string; onOpenTask?: () => void; referenceUrl?: string | null; cpuWaiting?: boolean }) {
  const { t, locale } = useLocale();
  if (motion.key === "not-started" || motion.key === "done" || (cpuWaiting && motion.key === "working")) return null;
  const hold = typeof motion.reason === "object" ? motion.reason : null;
  const label = motionLabel(t, locale, motion, working, taskTitle);
  const note = hold && !["operator", "external", "postponed", "unstated"].includes(hold.kind) ? hold.note : "";
  const refUrl = referenceUrl ?? (hold?.ref && /^https?:\/\//i.test(hold.ref) ? hold.ref : null);
  const age = motion.since ? fmtAgeSeconds(Math.max(0, (nowMs - Date.parse(motion.since)) / 1000)) : "";
  const fullText = [label, note, motion.due ? t("kanban.motion.due") : "", age, motion.holdStillSet ? t("kanban.motion.holdStillSet") : ""].filter(Boolean).join(" · ");
  const content = <>
    <span>{label}</span>
    {note ? <span> · {note}</span> : null}
    {motion.due ? <span> · {t("kanban.motion.due")}</span> : null}
    {age ? <span className="motion-age"> · {age}</span> : null}
    {motion.holdStillSet ? <span className="motion-age"> · {t("kanban.motion.holdStillSet")}</span> : null}
  </>;
  return <span className="motion-line block text-label leading-snug text-muted [overflow-wrap:anywhere]" data-motion={motion.key} title={hold ? `${fullText}\n${t(`kanban.hold.by.${hold.by}`)}` : undefined}>
    {onOpenTask ? <button type="button" onClick={onOpenTask}>{content}</button> : refUrl ? <a href={refUrl} target="_blank" rel="noreferrer">{content}</a> : content}
  </span>;
}
