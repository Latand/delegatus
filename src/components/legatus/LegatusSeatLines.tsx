"use client";

import { useEffect, useState } from "react";

import { ChevronRight } from "@/components/icons";
import { SeatTickDot } from "@/components/orchestrator/SeatTickBody";
import { seatTickReading } from "@/components/orchestrator/seatTickView";
import { useSeatTickSettings } from "@/components/orchestrator/useSeatTickSettings";
import { createResourcesLoader } from "@/components/ResourcesFooter";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { ResourcesSystem } from "@/lib/types";

/*
 * The lines under the Legatus seat's header (docs/design/legatus/build-plan.md,
 * slice 4; prototype README «What Legatus adds» 2): the tick's state and next
 * wake, a CPU and RAM gauge against the 75–80 % band Legatus keeps the
 * machines in, and «How far Legatus decides alone», closed. The question
 * count is not repeated here: the column's «Needs you N» says it once.
 */

/** The machines' target load (the operator's design, «keeps the machines loaded near 75–80 %»). */
export const LOAD_BAND = { from: 75, to: 80 } as const;
const RESOURCES_POLL_MS = 15_000;

export type LoadPlace = "below" | "in" | "above";

export function loadPlace(percent: number): LoadPlace {
  if (percent < LOAD_BAND.from) return "below";
  return percent > LOAD_BAND.to ? "above" : "in";
}

/** CPU as the load average over the cores, RAM as the share in use; null for a reading the machine did not give. */
export function loadPercents(system: ResourcesSystem | null | undefined): { cpu: number | null; ram: number | null } {
  if (!system) return { cpu: null, ram: null };
  const cpu = system.loadAverage !== undefined && system.cpuCores !== undefined && system.cpuCores > 0
    ? Math.round((100 * system.loadAverage) / system.cpuCores) : null;
  const ram = system.ramTotal > 0 ? Math.round((100 * (system.ramTotal - system.ramAvailable)) / system.ramTotal) : null;
  return { cpu, ram };
}

function useMachineLoad(active: boolean): ResourcesSystem | null {
  const [system, setSystem] = useState<ResourcesSystem | null>(null);
  useEffect(() => {
    if (!active) return;
    const loader = createResourcesLoader(fetch.bind(globalThis), (payload) => { if (payload.system) setSystem(payload.system); }, () => {});
    void loader.load();
    const timer = setInterval(() => { void loader.load(); }, RESOURCES_POLL_MS);
    return () => { clearInterval(timer); loader.dispose(); };
  }, [active]);
  return system;
}

const PLACE: Record<LoadPlace, MessageKey> = { below: "legatus.load.below", in: "legatus.load.in", above: "legatus.load.above" };
const FILL: Record<LoadPlace, string> = { below: "bg-accent", in: "bg-success", above: "bg-danger" };

/** One meter: its label, the bar with the band as a tinted box the fill never hides, and where it stands. */
function LoadMeter({ label, percent }: { label: string; percent: number | null }) {
  const { t } = useLocale();
  const place = percent === null ? null : loadPlace(percent);
  const words = percent === null ? t("legatus.load.unknown") : `${t("legatus.load.value", { percent: String(percent) })} · ${t(PLACE[place!])}`;
  return (
    <div data-legatus-meter={label} data-load-place={place ?? "unknown"} className="flex min-w-0 flex-1 items-center gap-2">
      <span className="w-9 shrink-0 text-label font-semibold text-secondary">{label}</span>
      <span
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { "aria-valuenow": Math.min(100, percent) })}
        aria-valuetext={words}
        className="relative h-2 min-w-[64px] flex-1 overflow-hidden rounded-full bg-sunken"
      >
        {percent === null ? null : <span className={`absolute inset-y-0 left-0 rounded-full ${FILL[place!]}`} style={{ width: `${Math.min(100, percent)}%` }} />}
        <span aria-hidden data-load-band="" className="absolute inset-y-0 border-x border-success/70 bg-success/20" style={{ left: `${LOAD_BAND.from}%`, width: `${LOAD_BAND.to - LOAD_BAND.from}%` }} />
      </span>
      <span className="shrink-0 text-label tabular-nums text-muted">{words}</span>
    </div>
  );
}

export function LegatusSeatLines({ project, now, initialSystem }: {
  project: string;
  /** Epoch ms, the page's clock. */
  now: number;
  /** A known reading, drawn without a request (the evidence drivers pass one). */
  initialSystem?: ResourcesSystem | null;
}) {
  const { t } = useLocale();
  const tick = useSeatTickSettings(project, true, "summary");
  const reading = seatTickReading({ answer: tick.answer, failed: tick.failed }, now, t);
  const measured = useMachineLoad(initialSystem === undefined);
  const load = loadPercents(initialSystem === undefined ? measured : initialSystem);
  return (
    <div data-legatus-lines="" className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2">
      <p data-legatus-tick={reading.state} className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui text-primary">
        <SeatTickDot tone={reading.tone} />
        <span className="font-semibold">{reading.status.headline}</span>
        {reading.status.detail ? <span className="min-w-0 text-muted">{reading.status.detail}</span> : null}
      </p>
      <div data-legatus-load="" className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
        <span className="flex shrink-0 items-center gap-1.5 text-label text-muted">
          <span aria-hidden className="inline-block h-2 w-3 rounded-sm border border-success/70 bg-success/20" />
          {t("legatus.load.band")}
        </span>
        <LoadMeter label={t("legatus.load.cpu")} percent={load.cpu} />
        <LoadMeter label={t("legatus.load.ram")} percent={load.ram} />
      </div>
      <details data-legatus-autonomy="" className="group min-w-0">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1 text-ui font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11 [&::-webkit-details-marker]:hidden">
          <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
          {t("legatus.autonomy.summary")}
        </summary>
        <p className="m-0 pb-1 pl-5 text-ui text-muted">{t("legatus.autonomy.body")}</p>
      </details>
    </div>
  );
}
