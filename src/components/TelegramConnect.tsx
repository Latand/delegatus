"use client";

import { useEffect, useRef, useState } from "react";

import { Send } from "lucide-react";

import { useTelegramBot, type TelegramBotState } from "@/hooks/useTelegramBot";
import { useTelegramConnection, type TelegramConnectionState } from "@/hooks/useTelegramConnection";
import { useTelegramReports, type TelegramReportsState } from "@/hooks/useTelegramReports";
import { useLocale } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";
import type { TelegramPhase } from "@/lib/telegram/contracts";

import { Loader2, X } from "./icons";
import { TelegramBotRow } from "./settings/TelegramSection";
import { phaseColor, statusKey, TelegramAccount } from "./TelegramAccount";
import { Z } from "@/components/layers";

/**
 * The Telegram row and the panel it opens (issue #1059): the personal account
 * (`TelegramAccount.tsx`) and the way into the bot's settings. The phone draws
 * a row and a bottom sheet, the sidebar a line and a panel beside it.
 */

export function TelegramPanel({ state, reports, bot, onClose }: { state: TelegramConnectionState; reports?: TelegramReportsState; bot?: TelegramBotState; onClose: () => void }) {
  const { t } = useLocale();
  const { busy } = state;
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  return (
    <>
      {/* Mobile-only scrim absorbing the outside tap (AccountsPanel), dimmed
          like the phone's other sheets so the screen beneath reads as behind. */}
      <button
        type="button"
        aria-hidden
        tabIndex={-1}
        aria-label={t("telegram.close")}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className={`fixed inset-0 ${Z.modal} cursor-default bg-black/40 sm:hidden`}
        data-telegram-scrim
      />
      <div
        role="dialog"
        aria-label={t("telegram.title")}
        aria-busy={busy}
        onKeyDown={(event) => handleOverlayEscape(event, onClose)}
        className={`fixed inset-x-0 bottom-0 ${Z.modal} flex max-h-[88dvh] w-full flex-col overflow-y-auto overscroll-contain rounded-t-[16px] border-t border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-2 sm:absolute sm:inset-x-auto sm:bottom-1 sm:left-full sm:ml-2 sm:max-h-[min(560px,calc(100vh-24px))] sm:w-[320px] sm:rounded-[14px] sm:border sm:pb-0`}
      >
        <header className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Send className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--color-accent)" }} aria-hidden />
          <span className="text-[12.5px] font-bold">{t("telegram.title")}</span>
          <button
            ref={closeRef}
            type="button"
            aria-label={t("telegram.close")}
            onClick={onClose}
            className="ml-auto inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0 sm:min-w-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </header>

        <div className="flex flex-col gap-2 px-3 py-2.5">
          <TelegramAccount state={state} reports={reports} onClose={onClose} />

          {bot ? <TelegramBotRow state={bot} onOpen={onClose} /> : null}
        </div>
      </div>
    </>
  );
}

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
