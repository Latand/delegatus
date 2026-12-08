"use client";

import { Siren } from "lucide-react";

import { ChevronRight } from "@/components/icons";
import { seatTickLocalTime } from "@/components/orchestrator/seatTickView";
import { useLocale } from "@/lib/i18n";
import type { LegatusIncident as Incident } from "@/lib/orchestrator/legatusScreen";

/**
 * The open incident as its own danger-coloured section (docs/design/legatus/build-plan.md,
 * slice 4; its data comes with slice 12a): since when, what happened, what
 * Legatus does about it, and the form that holds the fix, which a press opens.
 * Under the desktop seat's head it is a band of the seat's width; on the phone
 * it stands under the card's action as a box on the card's own left edge. The
 * link shares the second line where it fits.
 */
export function LegatusIncident({ incident, now, phone = false, onOpenForm }: {
  incident: Incident;
  /** Epoch ms, the page's clock. */
  now: number;
  phone?: boolean;
  onOpenForm: (reviewId: string) => void;
}) {
  const { t, locale } = useLocale();
  const since = seatTickLocalTime(incident.since, now, locale);
  const { form } = incident;
  return (
    <section
      data-legatus-incident=""
      aria-label={t("legatus.incident.title")}
      className={`flex min-w-0 shrink-0 gap-2 bg-danger-soft text-ui text-primary ${phone ? "rounded-control border border-danger/30 px-2.5 pb-1 pt-2.5" : "border-b border-danger/30 px-3 py-1.5"}`}
    >
      <Siren className="mt-px h-4 w-4 shrink-0 text-danger" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
        <p data-legatus-incident-what="" className="m-0 basis-full [overflow-wrap:anywhere]">
          <strong className="font-semibold text-danger">{since ? t("legatus.incident.since", { time: since }) : t("legatus.incident.title")}</strong>
          {" "}{incident.what}
        </p>
        <p data-legatus-incident-doing="" className="m-0 [overflow-wrap:anywhere]">
          <span className="font-semibold">{t("legatus.incident.doing")}</span>{" "}{incident.doing}
        </p>
        {form ? (
          <button
            type="button"
            data-legatus-incident-form={form.reviewId}
            onClick={() => onOpenForm(form.reviewId)}
            className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-control text-left font-semibold text-danger underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${phone ? "min-h-11" : "min-h-6"}`}
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{t("legatus.incident.form", { title: form.title })}</span>
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
          </button>
        ) : null}
      </div>
    </section>
  );
}
