"use client";

import { TriangleAlert } from "lucide-react";

import { useLocale, type TFunction } from "@/lib/i18n";
import type { SeatTransitionBlocker } from "@/lib/orchestrator/seatRecords";

function clockLabel(at: string | null, locale: string): string | null {
  const timestamp = Date.parse(at ?? "");
  if (!at || !Number.isFinite(timestamp)) return null;
  return new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(timestamp);
}

/**
 * A seat change refused because another request's intent still holds the
 * seat. Status and reason come first; what clears it follows; the ids stay in
 * the tooltip for whoever has to trace it.
 */
export function SeatBlockedNotice({ blocker, t }: { blocker: SeatTransitionBlocker; t: TFunction }) {
  const { locale } = useLocale();
  const started = clockLabel(blocker.designatedAt, locale) ?? "—";
  const clears = clockLabel(blocker.clearsAt, locale);
  const ids = t("orchPanel.blockedIds", { request: blocker.clientRequestId, launch: blocker.launchId ?? "—" });
  return (
    <div
      className="shrink-0 rounded-surface border border-danger/40 bg-danger-soft px-3 py-2.5"
      role="alert"
      data-orchestrator-intent-error
      data-orchestrator-blocked={blocker.state}
    >
      <p className="flex items-center gap-1.5 text-ui font-semibold text-danger">
        <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
        {t("orchPanel.blockedTitle")}
      </p>
      <p className="mt-1 text-ui leading-4 text-secondary" title={ids} data-orchestrator-blocked-reason>
        {t(blocker.automatic ? "orchPanel.blockedByAutomatic" : "orchPanel.blockedByRequest", { time: started })}
        {" "}
        {t(`orchPanel.blocked.${blocker.state}` as const)}
      </p>
      <p className="mt-1 text-caption text-muted" data-orchestrator-blocked-clears>
        {clears ? t("orchPanel.blockedClearsAt", { time: clears }) : t("orchPanel.blockedClearsOnSettle")}
      </p>
    </div>
  );
}
