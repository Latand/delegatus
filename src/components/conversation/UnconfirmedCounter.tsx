"use client";

import { useLocale } from "@/lib/i18n";

import { requestMessageMenu, useDeliveryIssues } from "./unconfirmedDeliveries";

/** A shortcut to the oldest message of each kind, including off-screen rows. */
export function UnconfirmedCounter({ cardId }: { cardId: string }) {
  const { t } = useLocale();
  const issues = useDeliveryIssues(cardId);
  if (!issues.length) return null;
  const rows = issues.filter(row => !row.lost);
  const failed = issues.filter(row => row.lost);
  const label = t("composer.unconfirmed.counterAria", { count: rows.length });
  return <>
    {failed.length > 0 && <button type="button" className="fld-unconfirmed" data-lost-counter={failed.length}
      onClick={() => requestMessageMenu(cardId, failed[0]!.key)}>
      <span className="text-danger">{t("runtime.receipt.chip", { count: failed.length })}</span>
    </button>}
    {rows.length > 0 && <button
      type="button"
      data-unconfirmed-counter={rows.length}
      aria-label={label}
      title={label}
      onClick={() => requestMessageMenu(cardId, rows[0]!.key)}
      className="fld-unconfirmed"
    >
      <i aria-hidden />
      <span aria-hidden>{rows.length}</span>
    </button>}
  </>;
}
