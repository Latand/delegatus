"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { EngineAccountsState } from "@/hooks/useEngineAccounts";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";

import { X } from "./icons";
import { Z } from "./layers";
import { engineTintOf } from "./utils";

export function engineDisplay(engine: "claude" | "codex"): string {
  return engine === "claude" ? "Claude" : "Codex";
}

/** The columns the percentages and dates stand in, named once for every row under it. */
export function LimitsCaption({ className }: { className: string }) {
  const { t } = useLocale();
  return <span data-accounts-caption className={`whitespace-nowrap text-muted ${className}`}>{t("accounts.limitsCaption")}</span>;
}

/** The sidebar opens one account with its controls, plus a compact row for
    each other account. Bound the list just as the real scroller is bounded. */
export function AccountsPanelShell({ state, placement = "footer", focusAccountId, onClose, pending = false, children }: {
  state: EngineAccountsState;
  placement?: "footer" | "header";
  focusAccountId?: string | null;
  onClose: () => void;
  pending?: boolean;
  children: ReactNode;
}) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const { engine, mutation } = state;
  // Reserve the header and add/cleanup rows (Claude also has a provider
  // row), one expanded account, then the compact rows with or without meters.
  const controls = engine === "claude" ? 161 : 119;
  const expanded = focusAccountId ?? state.active;
  const compact = state.accounts.reduce((px, account) => account.id === expanded ? px : px + (account.limits ? 72 : 34), 0);
  const list = 154 + compact + (state.inactive?.length ? 34 : 0);
  const height = placement === "footer" && !phone ? controls + Math.min(list, 560) : undefined;
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  /* The whole dialog stays inside the viewport: it is anchored by one edge
     (its bottom for the footer flyout and the phone sheet, its top under the
     header), so its height is bounded by the room on that side, and anything
     past it scrolls inside the dialog under its own header. */
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const node = dialogRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const growsDown = placement === "header" && window.matchMedia("(min-width: 640px)").matches;
      setMaxHeight(Math.max(160, Math.floor(growsDown ? window.innerHeight - rect.top - 8 : rect.bottom - 8)));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [placement]);
  const engineName = engineDisplay(engine);
  // Desktop anchor per caller; both share the mobile bottom sheet. The header
  // placement drops downward (`sm:top-full`) so an overflow-hidden ancestor
  // can't clip the panel; the footer keeps the bottom-aligned right-side flyout.
  const placementClass =
    placement === "header"
      ? "sm:absolute sm:top-full sm:left-0 sm:mt-2 sm:bottom-auto sm:translate-x-0"
      : "sm:absolute sm:bottom-1 sm:left-full sm:ml-2 sm:translate-x-0";

  // Retry removes its own button. Keep Escape on the surviving header.
  useLayoutEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, [pending]);

  return (
    <>
      {/* Mobile-only backdrop that absorbs the outside tap so it closes only the
          sheet, never the project drawer beneath it (desktop is a flyout). */}
      <button
        type="button"
        aria-hidden
        tabIndex={-1}
        aria-label={t("accounts.close")}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className={`fixed inset-0 ${Z.modal} cursor-default sm:hidden`}
      />
      <div
        role="dialog"
        aria-label={t("accounts.titleFor", { engine: engineName })}
        aria-busy={pending || mutation !== null}
        onKeyDown={(event) => handleOverlayEscape(event, onClose)}
        ref={dialogRef}
        style={{ height, maxHeight: maxHeight ?? undefined }}
        className={`fixed bottom-3 left-1/2 ${Z.modal} flex w-[min(400px,calc(100vw-16px))] -translate-x-1/2 flex-col overflow-y-auto rounded-[14px] border border-border bg-card shadow-2 ${placementClass}`}
      >
        <header className="sticky top-0 z-[1] flex shrink-0 items-center gap-2 rounded-t-[14px] border-b border-border bg-card px-3 py-2">
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: engineTintOf(engine).color }} />
          <span className="text-[12.5px] font-bold">{t("accounts.titleFor", { engine: engineName })}</span>
          <LimitsCaption className={`ml-auto ${phone ? "text-[12px]" : "text-[11px]"}`} />
          <button
            ref={closeRef}
            type="button"
            aria-label={t("accounts.close")}
            onClick={onClose}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0 sm:min-w-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </header>

        {children}
      </div>
    </>
  );
}
