"use client";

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
      className="fld-unconfirmed"
    >
      <i aria-hidden />
      <span aria-hidden>{rows.length}</span>
    </button>
  );
}
