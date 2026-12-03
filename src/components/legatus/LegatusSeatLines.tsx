"use client";

import { useSeatLocale } from "@/hooks/useSeatLocale";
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
 * slice 4, with the operator's changes of 2026-12-01): the tick's state and
 * next wake, CPU and RAM meters against the 75–85 % band Legatus keeps the
 * machines in, and «How far Legatus decides alone», closed. The question
 * count is not repeated here: the column's «Needs you N» says it once.
 */

/** The machines' target load: the operator's band of 2026-12-01, 75–85 %. */
export const LOAD_BAND = { from: 75, to: 85 } as const;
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
/* The band on the empty track, under the fill: a tint of the muted ink, which
   reads on the sunken track in both themes. */
const BAND = { backgroundColor: "color-mix(in oklab, var(--color-muted) 45%, transparent)" } as const;
/* Where the fill covers the band, a lighter tone of the fill itself: the bar
   stays one bar, and the band still shows inside it. */
const BAND_IN_FILL = { backgroundColor: "color-mix(in oklab, var(--color-card) 32%, transparent)" } as const;

/**
 * One meter in the System panel's style: a 4 px track, the fill in the
 * muted ink and red only above the band, the number at the right. The band
 * lies under the fill and shows as a lighter tone where the fill covers it,
 * so a full bar is one continuous bar. Its row
 * is three cells of the parent's grid, so CPU and RAM line up label to label
 * and number to number. It has no handle: nothing here is set by dragging.
 */
function LoadMeter({ label, percent }: { label: string; percent: number | null }) {
  const { t } = useLocale();
  const place = percent === null ? null : loadPlace(percent);
  const value = percent === null ? t("legatus.load.unknown") : t("legatus.load.value", { percent: String(percent) });
  return (
    <>
      <span data-legatus-meter-label={label} className="text-label font-semibold text-secondary">{label}</span>
      <span
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { "aria-valuenow": Math.min(100, percent) })}
        aria-valuetext={place ? `${value} · ${t(PLACE[place])}` : value}
        data-legatus-meter={label}
        data-load-place={place ?? "unknown"}
        className="relative block h-[4px] min-w-0 overflow-hidden rounded-full bg-sunken"
      >
        <span aria-hidden data-load-band="" className="absolute inset-y-0" style={{ ...BAND, left: `${LOAD_BAND.from}%`, width: `${LOAD_BAND.to - LOAD_BAND.from}%` }} />
        {percent === null ? null : (
          <span aria-hidden data-load-fill="" className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${Math.min(100, percent)}%`, backgroundColor: place === "above" ? "var(--color-danger)" : "var(--color-muted)" }} />
        )}
        {percent !== null && percent > LOAD_BAND.from ? (
          <span aria-hidden data-load-band-in-fill="" className="absolute inset-y-0"
            style={{ ...BAND_IN_FILL, left: `${LOAD_BAND.from}%`, width: `${Math.min(percent, LOAD_BAND.to) - LOAD_BAND.from}%` }} />
        ) : null}
      </span>
      <span data-legatus-meter-value={label} className={`text-right text-label tabular-nums ${place === "above" ? "font-semibold text-danger" : "text-muted"}`}>{value}</span>
    </>
  );
}

/** CPU and RAM as two identical rows on one grid, under the band's legend. */
export function LegatusLoad({ system }: { system: ResourcesSystem | null }) {
  const { t } = useLocale();
  const load = loadPercents(system);
  return (
    <div data-legatus-load="" className="flex min-w-0 flex-col gap-1.5">
      <span className="flex items-center gap-1.5 text-label text-muted">
        <span aria-hidden className="inline-block h-[4px] w-3 rounded-full" style={BAND} />
        {t("legatus.load.band")}
      </span>
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5">
        <LoadMeter label={t("legatus.load.cpu")} percent={load.cpu} />
        <LoadMeter label={t("legatus.load.ram")} percent={load.ram} />
      </div>
    </div>
  );
}

/** «How far Legatus decides alone», closed. */
export function LegatusAutonomy() {
  const { t } = useLocale();
  return (
    <details data-legatus-autonomy="" className="group min-w-0">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1 text-ui font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
        {t("legatus.autonomy.summary")}
      </summary>
      <p className="m-0 pb-1 pl-5 text-ui text-muted">{t("legatus.autonomy.body")}</p>
    </details>
  );
}

/**
 * The section under the Legatus seat's head, one inset and one gap: on the
 * desktop, whose head already carries the state, engine, workers and tick
 * switch, it opens with the tick's last and next wake; then the machine's
 * load and the closed autonomy disclosure. An incident (slice 12a) takes its
 * own section above it when one exists.
 */
export function LegatusSeatLines({ project, now, initialSystem, tick = true, framed = true }: {
  project: string;
  /** Epoch ms, the page's clock. */
  now: number;
  /** A known reading, drawn without a request (the evidence drivers pass one). */
  initialSystem?: ResourcesSystem | null;
  /** The tick's wake line; the phone card says the tick in its facts row instead. */
  tick?: boolean;
  /** Under the desktop seat's head it brings its own inset; inside the phone card it takes the card's. */
  framed?: boolean;
}) {
  const measured = useMachineLoad(initialSystem === undefined);
  return (
    <div data-legatus-lines="" className={`flex shrink-0 flex-col gap-2 border-t border-border ${framed ? "px-3 py-2.5" : "pt-2"}`}>
      {tick ? <LegatusTickLine project={project} now={now} /> : null}
      <LegatusLoad system={initialSystem === undefined ? measured : initialSystem} />
      <LegatusAutonomy />
    </div>
  );
}

/** The tick's state with its last and next wake, in the switch's own words. */
function LegatusTickLine({ project, now }: { project: string; now: number }) {
  const { t } = useSeatLocale(project);
  const tick = useSeatTickSettings(project, true, "summary");
  const reading = seatTickReading({ answer: tick.answer, failed: tick.failed }, now, t);
  return (
    <p data-legatus-tick={reading.state} className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui text-primary">
      <SeatTickDot tone={reading.tone} />
      <span className="font-semibold">{reading.status.headline}</span>
      {reading.status.detail ? <span className="min-w-0 text-muted">{reading.status.detail}</span> : null}
    </p>
  );
}
