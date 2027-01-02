"use client";

import { useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { TaskMotion } from "@/lib/tasks/motion";

import { motionParts } from "./motionText";

/** The reason stays above the collapsed contents. A needs-you question has
    its own slot immediately below this line in the sibling card design. */
export function TaskMotionLine({ laneShown = false, motion, working, nowMs, plain = false, full = false, taskTitle, onOpenTask, referenceUrl, finding, workerWaitShown = false, cpuWaiting = false }: { finding?: BoardTask["finding"]; /** A lane row on the card states how its work ended. */ laneShown?: boolean; motion: TaskMotion; working: number; nowMs: number; plain?: boolean; full?: boolean; taskTitle?: string; onOpenTask?: () => void; referenceUrl?: string | null; workerWaitShown?: boolean; cpuWaiting?: boolean }) {
  const { t, locale } = useLocale();
  const parts = motionParts(t, locale, { finding, motion, working, nowMs, laneShown, taskTitle, workerWaitShown, cpuWaiting });
  if (!parts) return null;
  const { recurrence, label, note, due, age, stillSet, hold, text } = parts;
  const refUrl = referenceUrl ?? (hold?.ref && /^https?:\/\//i.test(hold.ref) ? hold.ref : null);
  const content = <>
    {recurrence ? <span data-finding-recurrence="">{recurrence.count} · {t("kanban.finding.lastSeen")} <time dateTime={recurrence.lastSeenAt} title={recurrence.lastSeenDate}>{recurrence.lastSeen}</time></span> : null}
    {label !== null ? <span>{recurrence ? " · " : ""}{label}</span> : null}
    {note ? <span>{label === null && !recurrence ? "" : " · "}{note}</span> : null}
    {due ? <span> · {due}</span> : null}
    {age ? <span className="motion-age"> · {age}</span> : null}
    {stillSet ? <span className="motion-age"> · {stillSet}</span> : null}
  </>;
  return <span className="motion-line block text-label leading-snug text-muted [overflow-wrap:anywhere]" data-motion={motion.key} data-motion-full={full || undefined} title={hold ? `${text}\n${t(`kanban.hold.by.${hold.by}`)}` : undefined}>
    {!plain && onOpenTask ? <button type="button" onClick={onOpenTask}>{content}</button> : !plain && refUrl ? <a href={refUrl} target="_blank" rel="noreferrer">{content}</a> : content}
  </span>;
}
