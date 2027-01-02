import { fmtAgeWith } from "@/components/utils";
import type { Locale, TFunction } from "@/lib/i18n";
import type { TaskMotion } from "@/lib/tasks/motion";
import type { BoardTask, TaskHold } from "@/lib/tasks/types";

export interface MotionInput {
  finding?: BoardTask["finding"];
  motion: TaskMotion;
  working: number;
  nowMs: number;
  /** A lane row on the card states how its work ended. */
  laneShown?: boolean;
  taskTitle?: string;
  workerWaitShown?: boolean;
  cpuWaiting?: boolean;
}

export interface MotionParts {
  recurrence: { count: string; lastSeen: string; lastSeenAt: string; lastSeenDate: string } | null;
  /** The motion's own words, or null when only the recurrence is said. */
  label: string | null;
  note: string;
  due: string;
  age: string;
  stillSet: string;
  hold: TaskHold | null;
  /** The whole line in one string. */
  text: string;
}

/** What the motion line says, or null when it is not drawn. */
export function motionParts(t: TFunction, locale: Locale, { finding, motion, working, nowMs, laneShown = false, taskTitle, workerWaitShown = false, cpuWaiting = false }: MotionInput): MotionParts | null {
  const recurred = finding && finding.count > 1 ? finding : null;
  const held = cpuWaiting && motion.key === "working";
  /* A stopped task with no declared reason and a lane row under it: the row
     says how the work ended, so «no reason given» would only contradict it. */
  const hold = typeof motion.reason === "object" ? motion.reason : null;
  const repeatedWait = workerWaitShown && hold?.kind === "worker";
  const quiet = repeatedWait || motion.key === "not-started" || motion.key === "done" || (laneShown && motion.key === "stopped" && !motion.reason) || held;
  if (quiet && !recurred && !(repeatedWait && hold.note)) return null;
  const dateText = (at: string) => new Date(at).toLocaleString(locale === "uk" ? "uk-UA" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const ageSince = (at: string) => fmtAgeWith(t, Math.max(0, (nowMs - Date.parse(at)) / 1000));
  const date = hold?.until ? dateText(hold.until) : "";
  const label = quiet || motion.key === "not-started" || motion.key === "done" ? null : hold ? t(`kanban.hold.${hold.kind}`, { note: hold.note, ref: taskTitle ?? hold.ref?.match(/\/(?:pull|issues)\/(\d+)/)?.[1] ?? hold.ref ?? "?", date })
    : motion.reason === "paused" ? t("kanban.motion.paused")
      : motion.key === "working" && working ? t("kanban.motion.workingN", { count: working }) : t(`kanban.motion.${motion.key}`);
  const note = hold && !["operator", "external", "postponed", "unstated"].includes(hold.kind) ? hold.note : "";
  const recurrence = recurred ? { count: t("kanban.finding.count", { count: recurred.count }), lastSeen: ageSince(recurred.lastSeenAt), lastSeenAt: recurred.lastSeenAt, lastSeenDate: dateText(recurred.lastSeenAt) } : null;
  const due = motion.due ? t("kanban.motion.due") : "";
  const age = !quiet && motion.since ? ageSince(motion.since) : "";
  const stillSet = motion.holdStillSet ? t("kanban.motion.holdStillSet") : "";
  const text = [recurrence ? `${recurrence.count} · ${t("kanban.finding.lastSeen")} ${recurrence.lastSeen}` : "", label, note, due, age, stillSet].filter(Boolean).join(" · ");
  return { recurrence, label, note, due, age, stillSet, hold, text };
}
