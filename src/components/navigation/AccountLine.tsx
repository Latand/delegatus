"use client";

import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

import { Loader2 } from "../icons";
import { barColor } from "../limitColor";
import { ReserveBar } from "../meters";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/** A pressable part of a line. Its 6 px sides and the line's 2 px put the words on the sidebar's 16 px edge. */
const PART = `flex h-[22px] items-center gap-1.5 rounded-[7px] px-1.5 text-left hover:bg-canvas pointer-coarse:h-11 ${FOCUS}`;
/** The height every line of the accounts' list has. */
export const LINE_HEIGHT = "h-[26px] pointer-coarse:h-11";

/** The words of a line that is one button from edge to edge, as Copilot's, Antigravity's and Telegram's are. */
export const LINE_ROW = `flex ${LINE_HEIGHT} w-full items-center gap-1.5 rounded-[7px] px-2 text-left`;
export const WHOLE_LINE = `${LINE_ROW} hover:bg-canvas ${FOCUS}`;

/** What is left of a window: the window's word, the share in the colour it has earned, and its bar. */
export function LeftValue({ word, left, engineColor, tintPercent = false }: { word: string; left: number; engineColor: string; tintPercent?: boolean }) {
  const color = barColor(left, engineColor);
  return (
    <>
      <span data-meter-value="" className="shrink-0 text-[11px] tabular-nums text-muted">
        {word} <span data-account-left={Math.round(left)} className="font-bold" style={{ color: tintPercent && left <= 30 ? color : "var(--color-primary)" }}>{Math.round(left)}%</span>
      </span>
      <ReserveBar percent={left} color={color} />
    </>
  );
}

export interface AccountLineProps {
  account: string;
  name: string;
  /** The mark that names the engine, after the account as an icon follows its word. */
  mark: ReactNode;
  engineColor: string;
  /** The account new agents start on; `several` when it stands among others. */
  active: boolean;
  several: boolean;
  /** What is left of the week, or null where the engine reports no such window. */
  left: number | null;
  /** What stands in place of the amount. */
  reason: string;
  /** Every window and why the reading is old, as the tooltip says them. */
  summary: string;
  /** Why the reading is old: the amber dot on the mark. */
  staleReason: string | null;
  /** The numbers are old ones. */
  faint: boolean;
  /** A switch of account is under way. */
  busy: boolean;
  openLabel: string;
  open: boolean;
  onOpen: () => void;
  chartLabel: string;
  chartOpen: boolean;
  /** Absent while there is no account to chart. */
  onChart?: () => void;
}

/** One Claude or Codex account: its name opens the engine's accounts on it, its value and bar open its burndown chart. */
export function AccountLine({ account, name, mark, engineColor, active, several, left, reason, summary, staleReason, faint, busy, openLabel, open, onOpen, chartLabel, chartOpen, onChart }: AccountLineProps) {
  const { t } = useLocale();
  const value = left === null
    ? <span data-account-note="" className="min-w-0 truncate text-right text-[10px] text-muted">{reason}</span>
    : <LeftValue tintPercent word={t("limits.weekValue")} left={left} engineColor={engineColor} />;
  /* The name is never cut to make room for a reason: the reason takes what the name leaves. */
  const room = left === null ? "min-w-0 flex-1 justify-end" : "shrink-0";
  return (
    <div data-system-line="" data-snap="" data-counted="" data-account-line-of={account} className={`flex ${LINE_HEIGHT} items-center px-0.5 ${faint ? "opacity-60" : ""}`}>
      <button
        type="button"
        data-account-open={account}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-current={active && several ? "true" : undefined}
        aria-label={openLabel}
        title={summary}
        onClick={onOpen}
        className={`${PART} min-w-0 ${left === null ? "flex-initial" : "flex-1"}`}
      >
        <span data-meter-name="" className={`min-w-0 truncate text-[11.5px] ${active ? "font-semibold text-primary" : "font-medium text-secondary"}`}>{name}</span>
        <span className="relative flex shrink-0">
          {mark}
          {staleReason ? <span data-limits-stale-dot="" title={staleReason} className="absolute -right-[3px] -top-[3px] h-1.5 w-1.5 rounded-full bg-warning ring-1 ring-card" /> : null}
        </span>
        {busy ? <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden /> : null}
      </button>
      {onChart ? (
        <button type="button" data-account-chart-open={account} aria-haspopup="dialog" aria-expanded={chartOpen} aria-label={chartLabel} title={summary} onClick={onChart} className={`${PART} ${room}`}>{value}</button>
      ) : (
        <span title={staleReason ?? undefined} className={`flex px-1.5 ${room}`}>{value}</span>
      )}
    </div>
  );
}
