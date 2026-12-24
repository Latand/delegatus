"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";
import type { ResourcesPayload } from "@/lib/types";

import { CleanupPanel, DiskPressureNotice, lowDiskVolumes, MemoryPressureLines, resourcesStaleReason, ServicePriorityLines, useResources, viewerAmount } from "../ResourcesFooter";
import { fmtBytes } from "../resources/fmtBytes";
import { WorktreeDrilldown } from "../resources/WorktreeDrilldown";
import { fmtAge } from "../utils";
import { useOutsidePress } from "./useFlyout";

const GIB = 1024 ** 3;
/** An amount in the line's own unit: whole from ten up, one decimal under it. */
const amount = (bytes: number) => (bytes >= 10 * GIB ? String(Math.round(bytes / GIB)) : (bytes / GIB).toFixed(1));

/** What the line leaves out, at the head of the cleanup window: swap, Delegatus's own memory, service weights and every pressure notice. The section holds the one side padding, the window heading's own. */
function SystemDetails({ data, stale }: { data: ResourcesPayload; stale: string | null }) {
  const { t } = useLocale();
  const { system, viewer } = data;
  const facts: [string, string][] = [];
  if (system && system.swapTotal > 0) facts.push([t("resources.swap"), t("resources.usedOfTotalInWords", { used: fmtBytes(system.swapUsed), total: fmtBytes(system.swapTotal) })]);
  if (system?.loadAverage !== undefined && system.cpuCores) facts.push([t("nav.processor"), t("resources.cpuLoad", { load: system.loadAverage.toFixed(1), cores: system.cpuCores })]);
  if (viewer) facts.push([t("resources.viewer"), viewerAmount(viewer, t)]);
  return (
    <section data-system-details="" className="border-b border-border px-3 pb-1 pt-1">
      <dl className="pb-1.5 text-[11px] leading-[18px]">
        {facts.map(([name, value]) => (
          <div key={name} className="flex items-baseline justify-between gap-3">
            <dt className="font-semibold text-primary">{name}</dt>
            <dd className="text-right tabular-nums text-muted">{value}</dd>
          </div>
        ))}
        {system ? <div className="text-right tabular-nums text-muted">{stale ?? t("resources.captured", { age: fmtAge(Date.parse(system.capturedAt) / 1000) })}</div> : null}
      </dl>
      {data.servicePriority ? <div className="pb-2"><ServicePriorityLines priority={data.servicePriority} spelled /></div> : null}
      {data.memoryPressure ? <MemoryPressureLines pressure={data.memoryPressure} inset="" /> : null}
      {data.diskPressure ? <DiskPressureNotice pressure={data.diskPressure} merged inset="" /> : null}
    </section>
  );
}

/** The system block's last line: memory in use and the load on the processor. A press opens the cleanup window; a pressure warning colours the line and says itself. */
export function MemoryLine({ host }: { host: HTMLElement | null }) {
  const { t } = useLocale();
  const { snap, reload } = useResources();
  const [open, setOpen] = useState<"sessions" | "worktrees" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useOutsidePress(open === "sessions", "[data-engine-panel=\"memory\"], [data-memory-line]", () => setOpen(null));
  const close = () => {
    setOpen(null);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (open !== "sessions") return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") latest.current(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  /* No probe ever succeeded and no sessions either: nothing to say. */
  if (!snap || (!snap.data.system && snap.data.sessions.length === 0)) return null;
  const { system, sessions, viewer } = snap.data;
  const stale = resourcesStaleReason(t, snap);
  const memoryShort = snap.data.memoryPressure?.episode || (system !== null && system.ramAvailable < system.ramTotal / 10);
  const disks = lowDiskVolumes(snap.data.diskPressure);
  const warnings = [memoryShort ? t("nav.memoryShort") : null, disks.length ? t("nav.diskShort") : null].filter((text) => text !== null);
  const load = system?.loadAverage !== undefined && system.cpuCores ? Math.round((100 * system.loadAverage) / system.cpuCores) : null;
  const tone = disks.some((disk) => disk.level === "critical") ? "text-danger" : warnings.length ? "text-warning" : null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-memory-line=""
        data-memory-warning={warnings.length ? "" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open !== null}
        title={[...warnings, load === null ? null : t("nav.processorHint"), stale].filter(Boolean).join(". ")}
        onClick={() => setOpen((value) => (value ? null : "sessions"))}
        className={`flex min-h-5 w-full shrink-0 flex-wrap items-center gap-x-2 rounded-[6px] px-2 text-left text-ui leading-5 hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${tone ?? "text-secondary"} ${stale ? "opacity-60" : ""}`}
      >
        <span className="sr-only">{t("nav.openMemory")}. </span>
        {system ? (
          <span className="flex-1 whitespace-nowrap">{t("nav.memory")} <span className={`tabular-nums ${tone ? "font-semibold" : "text-primary"}`}>{t("nav.memoryOf", { used: amount(system.ramTotal - system.ramAvailable), total: amount(system.ramTotal) })}</span></span>
        ) : <span className="flex-1">{t("resources.title")} <span className="tabular-nums text-primary">{sessions.length}</span></span>}
        {load === null ? null : <span className="whitespace-nowrap">{t("nav.processor")} <span className={`tabular-nums ${tone ? "" : "text-primary"}`}>{t("nav.percent", { n: load })}</span></span>}
      </button>
      {/* The warning in words, for the reader the colour says nothing to. */}
      <span role="status" className="sr-only">{warnings.join(". ")}</span>
      {open && host ? createPortal(
        open === "worktrees" ? <WorktreeDrilldown onClose={close} /> : (
          <div data-engine-panel="memory">
            <CleanupPanel
              sessions={sessions}
              now={snap.at}
              sessionsStale={snap.data.sessionsStale === true}
              sessionsCapturedAt={snap.data.sessionsCapturedAt ?? null}
              viewer={viewer ?? null}
              background={snap.data.background}
              onRefresh={() => reload(true)}
              onClose={close}
              onWorktrees={() => setOpen("worktrees")}
              worktreeSweep={snap.data.worktreeSweep}
              summary={<SystemDetails data={snap.data} stale={stale} />}
            />
          </div>
        ),
        host,
      ) : null}
    </>
  );
}
