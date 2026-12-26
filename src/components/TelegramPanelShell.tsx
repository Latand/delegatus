"use client";

import { Send } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

import type { TelegramConnectionState } from "@/hooks/useTelegramConnection";
import { Z } from "@/components/layers";
import { useLocale } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";

import { X } from "./icons";

/** The Telegram panel's place, header and ×: around the panel, and around its download. */
export function TelegramPanelShell({ state, pending = false, onClose, children }: { state: TelegramConnectionState; pending?: boolean; onClose: () => void; children: ReactNode }) {
  const { t } = useLocale();
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, [pending]);
  // The connection prompt, credential form and report each need different room.
  const status = state.status;
  const height = status?.phase === "connected" ? "sm:h-[560px]"
    : status?.phase === "awaiting_scan" || status?.credentialsConfigured === false ? "sm:h-[400px]"
    : "sm:h-[222px]";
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
        aria-busy={pending || state.busy}
        onKeyDown={(event) => handleOverlayEscape(event, onClose)}
        className={`fixed inset-x-0 bottom-0 ${Z.modal} flex max-h-[88dvh] w-full flex-col overflow-y-auto overscroll-contain rounded-t-[16px] border-t border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-2 sm:absolute sm:inset-x-auto sm:bottom-1 sm:left-full sm:ml-2 sm:max-h-[min(560px,calc(100vh-24px))] sm:w-[320px] ${height} sm:rounded-[14px] sm:border sm:pb-0`}
      >
        <header className="sticky top-0 z-[1] flex shrink-0 bg-card items-center gap-2 border-b border-border px-3 py-2">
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

        {children}
      </div>
    </>
  );
}
