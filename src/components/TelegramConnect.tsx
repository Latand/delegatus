"use client";

import { useEffect, useRef, useState } from "react";

import { Send } from "lucide-react";

import { useTelegramBot } from "@/hooks/useTelegramBot";
import { useTelegramConnection } from "@/hooks/useTelegramConnection";
import { useTelegramReports } from "@/hooks/useTelegramReports";
import { useLocale } from "@/lib/i18n";
import type { TelegramPhase } from "@/lib/telegram/contracts";

import { Loader2 } from "./icons";
import { TelegramPanel } from "./onDemand/dialogs";
import { phaseColor, statusKey } from "./telegramPhase";

/** The Telegram row's state and its panel, for both of its drawings: the phone's row below and the sidebar's line (`navigation/TelegramLine.tsx`). */
export function useTelegramRow() {
  const { t } = useLocale();
  const state = useTelegramConnection();
  const [open, setOpen] = useState(false);
  /* Report state polls only while the panel is open — the footer row itself
     shows the connection, not the schedule. */
  const reports = useTelegramReports(open && state.status?.phase === "connected");
  /* The bot is its own account: its section polls whenever the panel is
     open, whatever the personal account's phase. */
  const bot = useTelegramBot(open);
  /* A connected bot is the connection too, whatever the personal account reads. The row reads it once when it
     mounts and again after the panel closes, with no interval of its own; while the panel is open its own poll
     is the fresher reading. */
  const [rowBotConnected, setRowBotConnected] = useState(false);
  useEffect(() => {
    if (open) return;
    let cancelled = false;
    void fetch("/api/telegram/bot")
      .then(async (response) => response.ok ? await response.json() as { bot?: { connected?: boolean } } : null)
      .catch(() => null)
      .then((body) => { if (!cancelled && body) setRowBotConnected(body.bot?.connected === true); });
    return () => { cancelled = true; };
  }, [open]);
  const botConnected = open ? bot.status?.connected === true : rowBotConnected;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const personalPhase = state.status?.phase ?? "disconnected";
  /* The personal account's own words win while it is anything but disconnected; with a bot and no account the row says so. */
  const botOnly = personalPhase === "disconnected" && botConnected;
  const phase: TelegramPhase = botOnly ? "connected" : personalPhase;
  const statusText = botOnly ? t("telegram.status.botConnected") : t(statusKey(personalPhase));

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  // Opening the panel refreshes the health reading it displays.
  useEffect(() => {
    if (open) void state.refresh(personalPhase === "connected" || personalPhase === "expired" || personalPhase === "error");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const dot = (
    <span
      aria-hidden
      className="h-2 w-2 rounded-full"
      style={{ backgroundColor: phaseColor(phase), boxShadow: phase === "disconnected" ? "inset 0 0 0 1.5px var(--color-border)" : "none" }}
    />
  );
  return {
    open, setOpen, triggerRef, statusText, dot, signingIn: Boolean(state.status?.login),
    panel: open ? <TelegramPanel state={state} reports={reports} bot={bot} onClose={close} /> : null,
  };
}

/** The phone's entry point, on its accounts screen. */
export function TelegramFooterRow() {
  const { t } = useLocale();
  const { open, setOpen, triggerRef, statusText, dot, signingIn, panel } = useTelegramRow();
  const containerRef = useRef<HTMLDivElement>(null);

  // Outside-pointer close only; Escape belongs to the panel's dialog subtree
  // (the EngineLimitsBlock pattern, so one press never closes two layers).
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open, setOpen]);

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("telegram.rowAria")}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-[44px] w-full items-center gap-2 px-3.5 py-1.5 text-left hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-[36px]"
      >
        <Send className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
        <span className="text-[11.5px] font-bold text-primary">{t("telegram.title")}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {signingIn ? <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none text-accent" aria-hidden /> : null}
          <span className="text-[10px] font-semibold text-muted">{statusText}</span>
          {dot}
        </span>
      </button>
      {panel}
    </div>
  );
}
