"use client";

import type { ReactNode } from "react";

import { useLocale, type TFunction } from "@/lib/i18n";
import { WEEKLY_WINDOW_MINUTES } from "@/lib/limitWindows";
import type { LimitWindow } from "@/lib/types";

import { Loader2 } from "../icons";
import { formatResetClock, windowLabel } from "../rateLimit";
import { besideRow, Hint } from "./Hint";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/** Under this much of the week left, the bar and the number warn. */
const LOW = 10;

const leftOf = (window: LimitWindow) => Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));

/** The windows a mark's popover names after the weekly amount its line already shows. */
export function limitWords(t: TFunction, session: LimitWindow | null, weekly: LimitWindow | null, now: number, because: string | null): string {
  const parts: string[] = [];
  const session5 = session ? windowLabel(t, "session", session.windowMinutes) : null;
  if (session) parts.push(t("nav.hoursLeft", { window: session5 === t("limits.5h") ? t("nav.fiveHours") : session5!, left: leftOf(session) }));
  else if (weekly) parts.push(t("nav.noHours"));
  if (weekly) {
    const month = typeof weekly.windowMinutes === "number" && weekly.windowMinutes > WEEKLY_WINDOW_MINUTES * 2;
    if (weekly.resetsAt !== null) parts.push(t(month ? "nav.monthResets" : "nav.weekResets", { at: formatResetClock(weekly.resetsAt, now) }));
  } else if (session) {
    if (session.resetsAt !== null) parts.push(t("nav.limitResets", { at: formatResetClock(session.resetsAt, now) }));
    parts.push(t("nav.noWeek"));
  }
  if (because) parts.push(because);
  const words = parts.join(", ") || t("nav.notRead");
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

export interface AccountLineProps {
  account: string;
  name: string;
  /** The engine's mark; its popover has the shorter window and the reset. */
  mark: ReactNode;
  words: string;
  /** What is left of the week, or null when the engine reports no such amount. */
  left: number | null;
  /** What stands in place of the amount when there is none. */
  note?: string | null;
  noteTone?: string;
  /** The reading is an old one. */
  stale?: boolean;
  /** A switch of account is under way. */
  busy?: boolean;
  /** The account new agents start on, where the engine has several. */
  current?: boolean;
  open: boolean;
  openLabel: string;
  onOpen: () => void;
}

/** One account of the system block: its mark, its name, and what is left of its week. A press opens the engine's accounts on this one. */
export function AccountLine({ account, name, mark, words, left, note, noteTone = "text-muted", stale, busy, current, open, openLabel, onOpen }: AccountLineProps) {
  const { t } = useLocale();
  const low = left !== null && left <= LOW;
  return (
    <div
      data-system-line=""
      data-snap=""
      data-counted=""
      data-account-line-of={account}
      className={`flex min-h-5 items-center gap-2 rounded-[6px] px-2 text-ui leading-4 hover:bg-canvas has-[[data-hint]:focus-visible]:bg-canvas ${open ? "bg-canvas" : ""}`}
    >
      <Hint label={name} text={words} place={besideRow("[data-system-line]")}>{mark}</Hint>
      <button
        type="button"
        data-account-open={account}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-current={current ? "true" : undefined}
        aria-label={[openLabel, left === null ? note : t("nav.weekLeftOf", { n: left })].filter(Boolean).join(". ")}
        onClick={onOpen}
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-[4px] py-0.5 text-left ${FOCUS}`}
      >
        <span className="min-w-0 flex-1 text-secondary [overflow-wrap:anywhere]">{name}</span>
        {busy ? <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden /> : null}
        {left === null ? (
          <span data-account-note="" className={`max-w-[104px] shrink-0 text-right text-label leading-[14px] ${noteTone}`}>{note}</span>
        ) : (
          <span className={`flex shrink-0 items-center gap-2 ${stale ? "opacity-60" : ""}`}>
            <span aria-hidden className="h-1 w-7 overflow-hidden rounded-full bg-border">
              <span className={`block h-full rounded-full ${low ? "bg-warning" : "bg-muted"}`} style={{ width: `${left}%` }} />
            </span>
            <span data-account-left={left} className={`w-8 whitespace-nowrap text-right tabular-nums ${low ? "font-semibold text-warning" : "text-primary"}`}>{t("nav.percent", { n: left })}</span>
          </span>
        )}
      </button>
    </div>
  );
}
