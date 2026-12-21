"use client";

import { DOT_CLASS } from "@/components/settings/StatusDot";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { requestMessageMenu, useUnconfirmedRows } from "./unconfirmedDeliveries";

/**
 * The composer row's count of the operator's messages whose own bubble reads
 * «delivery not confirmed» (kept by the operator's answer of 2026-12-19),
 * beside the own-message navigator: the amber dot and the number. Pressing it
 * brings the oldest such message into view with its menu open. Nothing is
 * drawn at zero.
 */
export function UnconfirmedCounter({ cardId }: { cardId: string }) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const rows = useUnconfirmedRows(cardId);
  if (!rows.length) return null;
  const label = t("composer.unconfirmed.counterAria", { count: rows.length });
  return (
    <button
      type="button"
      data-unconfirmed-counter={rows.length}
      aria-label={label}
      title={label}
      onClick={() => requestMessageMenu(cardId, rows[0]!.key)}
      className={`composer-ghost inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control px-2 text-label font-semibold tabular-nums text-secondary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
        phone ? "h-11 min-w-11" : "h-7"}`}
    >
      <span aria-hidden className={`block h-[7px] w-[7px] shrink-0 rounded-full ${DOT_CLASS.warn}`} />
      <span aria-hidden>{rows.length}</span>
    </button>
  );
}
