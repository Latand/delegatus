"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { startTransition, useEffect, useRef, useState } from "react";

import { modelDisplayName } from "@/lib/agent/models";
import { createFreshAwareCoalescer } from "@/lib/asyncCoalescer";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { DiskPressure, DiskVolume } from "@/lib/state/diskPressure";
import type { MemoryPressure } from "@/lib/state/memoryPressure";
import type { ResourceSession, ResourcesPayload, ResourcesViewer } from "@/lib/types";
import { seatKey } from "@/lib/seatWords";

import { X } from "./icons";
import { LINE_EDGE, MeterLine, type RailFooterDensity } from "./railFooterDensity";
import { fmtBytes } from "./resources/fmtBytes";
import { BackgroundWorkSection } from "./resources/BackgroundWork";
import { WorktreeDrilldown } from "./resources/WorktreeDrilldown";
import { bulkKillTargets, idleKillTargets, isStructuredHost, resourceCounts } from "./resources/hostSelection";
import { activityDot, engineTintOf, fmtAge } from "./utils";
import { Z } from "@/components/layers";

const POLL_MS = 30_000;
const INITIAL_POLL_DELAY_MS = 1_500;
const BULK_HOURS = [2, 6, 12] as const;

/** Bar color mirrors the limit window thresholds: amber under 30% headroom, red under 10%. */
function ramColor(availablePercent: number): string {
  if (availablePercent < 10) return "var(--color-danger)";
  if (availablePercent < 30) return "var(--color-warning)";
  return "var(--color-muted)";
}

function swapColor(usedPercent: number): string {
  if (usedPercent > 85) return "var(--color-danger)";
  if (usedPercent > 60) return "var(--color-warning)";
  return "var(--color-muted)";
}

/** Load average against the core count: amber from 70% of the cores, red once the run queue reaches the core count. */
function cpuColor(loadPercent: number): string {
  if (loadPercent >= 100) return "var(--color-danger)";
  if (loadPercent >= 70) return "var(--color-warning)";
  return "var(--color-muted)";
}

function MemoryRow({ label, usedPercent, color, note }: { label: string; usedPercent: number; color: string; note: string }) {
  const width = Math.max(1.5, Math.min(100, usedPercent));
  return (
    <div className="mt-1.5 first:mt-0">
      <div className="flex items-baseline justify-between">
        <span className="text-[11px] font-semibold text-primary">{label}</span>
        <span className="text-[11px] tabular-nums text-muted">{note}</span>
      </div>
      <div className="mt-1 h-[4px] overflow-hidden rounded-full bg-sunken">
        <div
          className="h-full rounded-full transition-[width] duration-700 ease-out"
          style={{ width: width + "%", backgroundColor: color }}
        />
      </div>
    </div>
  );
}

export function ServicePriorityLines({ priority }: { priority: NonNullable<ResourcesPayload["servicePriority"]> }) {
  const { t } = useLocale();
  const weights = (values: typeof priority.viewer) => t("resources.priorityWeights", {
    cpu: values.cpu ?? t("resources.priorityMissing"),
    io: values.ioUnit === "bfq" ? `BFQ ${values.io}` : values.io ?? t("resources.priorityMissing"),
  });
  return (
    <div className="space-y-0.5 text-[11px] leading-[14px] tabular-nums" data-service-priority>
      <div>{t(priority.agents ? "resources.priorityViewer" : "resources.priorityContainer")} · {weights(priority.viewer)}</div>
      {priority.agents && <div>{t("resources.priorityAgents")} · {weights(priority.agents)}</div>}
      {priority.warning ? <div role="status" className="text-warning">{t(priority.agents ? "resources.priorityWarning" : "resources.priorityContainerWarning")}</div> : null}
    </div>
  );
}

/** A poll that failed or lost its system probe keeps the previous numbers on
    screen (same sticky pattern as LimitsFooter), marked stale from the first
    poll that had to lean on them. */
export interface ResourcesSnap {
  data: ResourcesPayload;
  at: number;
  staleSince: number | null;
}

type ResourcesFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** One request channel for initial load, polling, and post-kill refreshes.
    Polls share an active request. A forced refresh waits for the active poll
    and then requests a fresh server snapshot. */
export function createResourcesLoader(
  fetcher: ResourcesFetcher,
  onPayload: (payload: ResourcesPayload, at: number) => void,
  onFailure: (at: number) => void,
) {
  const requests = createFreshAwareCoalescer<boolean>();
  const controller = new AbortController();
  let disposed = false;

  return {
    load(fresh = false): Promise<boolean> {
      if (disposed) return Promise.resolve(false);
      return requests.run(fresh, async (forceFresh) => {
        /* A fresh call may have waited behind an ordinary poll. Teardown can
           happen while it waits, so check again before starting another scan. */
        if (disposed) return false;
        const at = Date.now() / 1000;
        try {
          const res = await fetcher("/api/resources" + (forceFresh ? "?fresh=1" : ""), { signal: controller.signal });
          if (!res.ok) throw new Error(String(res.status));
          const json = (await res.json()) as ResourcesPayload;
          if (!disposed) onPayload(json, at);
          return true;
        } catch {
          if (!disposed) onFailure(at);
          return false;
        }
      });
    },
    dispose(): void {
      disposed = true;
      controller.abort();
    },
  };
}

export function stickySnap(prev: ResourcesSnap | null, next: ResourcesPayload, at: number): ResourcesSnap {
  const carriedSystem = next.system === null && (prev?.data.system ?? null) !== null;
  return {
    data: { ...next, system: next.system ?? prev?.data.system ?? null },
    at,
    staleSince: carriedSystem ? (prev?.staleSince ?? at) : null,
  };
}

/** Rail block above LimitsFooter: RAM, CPU load and swap pressure bars; clicking it opens
    the per-session cleanup list. With `fold` (the phone's Projects sheet) the block rests
    as one line, and a tap on it opens the `detail` density's readings above it. */
export function ResourcesFooter({ density: asked = "full", fold = false }: { density?: RailFooterDensity; fold?: boolean } = {}) {
  const { t } = useLocale();
  const density = fold ? "detail" : asked;
  const [unfolded, setUnfolded] = useState(false);
  const [snap, setSnap] = useState<ResourcesSnap | null>(null);
  const [open, setOpen] = useState(false);
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeWorktrees = () => {
    setWorktreesOpen(false);
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus());
  };

  /* The poll lives inside the effect (same shape as LimitsFooter); the ref
     hands the panel a way to force a fresh snapshot right after a kill. */
  const loadRef = useRef<(fresh?: boolean) => Promise<void>>(async () => {});
  useEffect(() => {
    let disposed = false;
    const loader = createResourcesLoader(
      fetch,
      (json, at) => {
        startTransition(() => {
          if (!disposed) setSnap((prev) => stickySnap(prev, json, at));
        });
      },
      (at) => {
        startTransition(() => {
          if (!disposed) setSnap((prev) => (prev ? { ...prev, staleSince: prev.staleSince ?? at } : prev));
        });
      },
    );
    const load = async (fresh = false) => {
      await loader.load(fresh);
    };
    loadRef.current = load;
    /* Board, limits and presence mount in the same frame. Starting this probe
       slightly later keeps their first responses and recurring work out of one
       main-thread burst. Reschedule after completion so later polls retain the
       separation instead of snapping back to the page-load clock. */
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      await load();
      if (!disposed) timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), INITIAL_POLL_DELAY_MS);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      loader.dispose();
      loadRef.current = async () => {};
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onDown = (event: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  const system = snap?.data.system ?? null;
  const sessions = snap?.data.sessions ?? [];
  const viewer = snap?.data.viewer ?? null;
  const sessionsStale = snap?.data.sessionsStale === true;
  const sessionsCapturedAt = snap?.data.sessionsCapturedAt ?? null;
  /* No probe ever succeeded and no sessions either: nothing to show. */
  if (!snap || (!system && sessions.length === 0)) return null;

  const ramUsed = system ? system.ramTotal - system.ramAvailable : 0;
  const ramUsedPct = system ? (100 * ramUsed) / system.ramTotal : 0;
  const ramAvailPct = system ? (100 * system.ramAvailable) / system.ramTotal : 100;
  const swapUsedPct = system && system.swapTotal > 0 ? (100 * system.swapUsed) / system.swapTotal : 0;
  const hasLoad = system?.loadAverage !== undefined && system.cpuCores !== undefined && system.cpuCores > 0;
  const loadPct = hasLoad ? (100 * system.loadAverage!) / system.cpuCores! : 0;
  const loadValues = hasLoad ? { load: system.loadAverage!.toFixed(1), cores: system.cpuCores! } : null;
  /* RAM and swap are each stated once, here: used of the total, with a bar of that share. */
  const usedOf = (used: number, total: number) => t("resources.usedOfTotal", { used: fmtBytes(used), total: fmtBytes(total) });
  const usedOfInWords = (used: number, total: number) => t("resources.usedOfTotalInWords", { used: fmtBytes(used), total: fmtBytes(total) });

  /* Why the amber dot is lit: the readings are old, or the session list is. */
  const staleReason = snap.staleSince
    ? t("resources.stale", { stale: fmtAge(snap.staleSince) })
    : sessionsStale
      ? sessionsCapturedAt
        ? t("resources.sessionsStaleDot", { age: fmtAge(Date.parse(sessionsCapturedAt) / 1000) })
        : t("resources.sessionsUnavailable")
      : null;
  const reading = [
    system ? `${t("resources.ram")} ${usedOfInWords(ramUsed, system.ramTotal)}` : t("resources.title"),
    loadValues ? `${t("resources.cpu")} ${t("resources.cpuLoad", loadValues)}` : null,
    system && system.swapTotal > 0 ? `${t("resources.swap")} ${usedOfInWords(system.swapUsed, system.swapTotal)}` : null,
    system && viewer ? `${t("resources.viewer")} ${viewerAmount(viewer, t)}` : null,
    system ? t("resources.captured", { age: fmtAge(Date.parse(system.capturedAt) / 1000) }) : null,
    staleReason,
  ].filter(Boolean).join(" · ");
  const cleanup = open ? (
    <CleanupPanel
      sessions={sessions}
      now={snap.at}
      sessionsStale={sessionsStale}
      sessionsCapturedAt={sessionsCapturedAt}
      viewer={viewer}
      background={snap.data.background}
      onRefresh={() => loadRef.current(true)}
      onClose={() => setOpen(false)}
      onWorktrees={() => { setOpen(false); setWorktreesOpen(true); }}
      worktreeSweep={snap.data.worktreeSweep}
    />
  ) : null;
  if (density !== "full") {
    /* The dot follows the name it qualifies. */
    const staleDot = staleReason ? <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-warning align-middle" data-testid="resources-stale-dot" title={staleReason} /> : null;
    const readings = (
      <>
        <button
          type="button"
          aria-expanded={open}
          aria-label={t("resources.openAria")}
          title={reading}
          onClick={() => setOpen((value) => !value)}
          className={`block w-full ${LINE_EDGE} py-1 text-left hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`}
        >
          {system ? (
            <>
              <MeterLine label={<>{t("resources.ram")}{staleDot}</>} value={usedOf(ramUsed, system.ramTotal)} percent={ramUsedPct} color={ramColor(ramAvailPct)} />
              {loadValues ? <MeterLine label={t("resources.cpu")} value={t("resources.cpuLoad", loadValues)} percent={loadPct} color={cpuColor(loadPct)} /> : null}
              {system.swapTotal > 0 ? <MeterLine label={t("resources.swap")} value={usedOf(system.swapUsed, system.swapTotal)} percent={swapUsedPct} color={swapColor(swapUsedPct)} /> : null}
              {/* Behind "Windows + priority": what Delegatus itself holds, and how old the reading is. */}
              {density === "detail" && viewer ? <span className="block" data-testid="resources-viewer-line" title={t("resources.viewerHint")}><MeterLine label={t("resources.viewer")} value={viewerAmount(viewer, t)} percent={null} color="var(--color-muted)" bar={false} /></span> : null}
              {density === "detail" ? <span data-meter-note="" className="block break-words pb-0.5 text-[10px] leading-[13px] text-muted">{t("resources.captured", { age: fmtAge(Date.parse(system.capturedAt) / 1000) })}</span> : null}
            </>
          ) : (
            <MeterLine label={<>{t("resources.title")}{staleDot}</>} value={sessions.length} percent={null} color="var(--color-muted)" />
          )}
        </button>
        {(density === "detail" || density === "line") && snap.data.servicePriority ? <div className={`${LINE_EDGE} pb-1`}><ServicePriorityLines priority={snap.data.servicePriority} /></div> : null}
        {snap.data.memoryPressure ? <MemoryPressureLines pressure={snap.data.memoryPressure} density={density} /> : null}
        {snap.data.diskPressure ? <DiskPressureNotice pressure={snap.data.diskPressure} density={density} /> : null}
      </>
    );
    return (
      /* In the sheet the line and the readings stand on the 16 px edges of its rows. */
      <div ref={panelRef} className={`relative shrink-0 ${fold ? "[--line-edge-end:16px] [--line-edge-start:16px]" : "border-t border-border"}`} data-resources-footer>
        {fold ? (
          <>
            {/* The readings stand above their line, so the line stays under the thumb that opens and folds them. */}
            {unfolded ? <div data-resources-readings="" className="max-h-[min(320px,40dvh)] overflow-y-auto overscroll-contain border-t border-border">{readings}</div> : null}
            <SystemLine open={unfolded} onToggle={() => setUnfolded((value) => !value)} data={snap.data} stale={staleReason} />
          </>
        ) : readings}
        {cleanup}
        {worktreesOpen ? <WorktreeDrilldown onClose={closeWorktrees} /> : null}
      </div>
    );
  }

  return (
    <div ref={panelRef} className="relative shrink-0 border-t border-border" data-resources-footer>
      <button
        type="button"
        aria-expanded={open}
        aria-label={t("resources.openAria")}
        onClick={() => setOpen((value) => !value)}
        className="block w-full px-3.5 pb-2.5 pt-2 text-left hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        {snap.staleSince || sessionsStale ? (
          <span
            className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-warning"
            data-testid="resources-stale-dot"
            title={snap.staleSince
              ? t("resources.stale", { stale: fmtAge(snap.staleSince) })
              : sessionsCapturedAt
                ? t("resources.sessionsStaleDot", { age: fmtAge(Date.parse(sessionsCapturedAt) / 1000) })
                : t("resources.sessionsUnavailable")}
          />
        ) : null}
        {system ? (
          <>
            <MemoryRow
              label={t("resources.ram")}
              usedPercent={ramUsedPct}
              color={ramColor(ramAvailPct)}
              note={usedOfInWords(ramUsed, system.ramTotal)}
            />
            {loadValues ? (
              <MemoryRow
                label={t("resources.cpu")}
                usedPercent={loadPct}
                color={cpuColor(loadPct)}
                note={t("resources.cpuLoad", loadValues)}
              />
            ) : null}
            {system.swapTotal > 0 ? (
              <MemoryRow
                label={t("resources.swap")}
                usedPercent={swapUsedPct}
                color={swapColor(swapUsedPct)}
                note={usedOfInWords(system.swapUsed, system.swapTotal)}
              />
            ) : null}
            {viewer ? (
              <span
                className="mt-1.5 flex items-baseline justify-between"
                data-testid="resources-viewer-line"
                title={t("resources.viewerHint")}
              >
                <span className="text-[11px] font-semibold text-primary">{t("resources.viewer")}</span>
                <span className="text-[11px] tabular-nums text-muted">{viewerAmount(viewer, t)}</span>
              </span>
            ) : null}
            <span className="mt-1.5 block text-right text-[9.5px] tabular-nums text-muted">
              {t("resources.captured", { age: fmtAge(Date.parse(system.capturedAt) / 1000) })}
            </span>
          </>
        ) : (
          <span className="text-[11px] font-semibold text-primary">{t("resources.title")}</span>
        )}
      </button>
      {snap.data.servicePriority ? <div className="px-3.5 pb-2"><ServicePriorityLines priority={snap.data.servicePriority} /></div> : null}
      {snap.data.memoryPressure ? <MemoryPressureLines pressure={snap.data.memoryPressure} /> : null}
      {snap.data.diskPressure ? <DiskPressureNotice pressure={snap.data.diskPressure} /> : null}
      {open ? (
        <CleanupPanel
          sessions={sessions}
          now={snap.at}
          sessionsStale={sessionsStale}
          sessionsCapturedAt={sessionsCapturedAt}
          viewer={viewer}
          background={snap.data.background}
          onRefresh={() => loadRef.current(true)}
          onClose={() => setOpen(false)}
          onWorktrees={() => { setOpen(false); setWorktreesOpen(true); }}
          worktreeSweep={snap.data.worktreeSweep}
        />
      ) : null}
      {worktreesOpen ? <WorktreeDrilldown onClose={closeWorktrees} /> : null}
    </div>
  );
}

/** The folded block: its name, memory and CPU as shares, and a dot when something
    in the open readings needs attention: red past a meter's red threshold or on a
    critically low disk, amber for every other warning. */
function SystemLine({ open, onToggle, data, stale }: { open: boolean; onToggle: () => void; data: ResourcesPayload; stale: string | null }) {
  const { t } = useLocale();
  const { system, servicePriority: priority, memoryPressure: memory, diskPressure: disk } = data;
  const ram = system ? (100 * (system.ramTotal - system.ramAvailable)) / system.ramTotal : null;
  const load = system?.loadAverage !== undefined && system.cpuCores ? (100 * system.loadAverage) / system.cpuCores : null;
  const swap = system && system.swapTotal > 0 ? (100 * system.swapUsed) / system.swapTotal : null;
  const share = (name: string, percent: number) => `${name} ${Math.round(percent)}%`;
  const meters = [ram === null ? null : ramColor(100 - ram), load === null ? null : cpuColor(load), swap === null ? null : swapColor(swap)];
  const low = disk?.episode ? disk.volumes.filter((volume) => volume.level === "warning" || volume.level === "critical") : [];
  /* What the line itself does not show, for the dot's spoken name. */
  const unseen = [
    swap !== null && swapColor(swap) !== "var(--color-muted)" ? share(t("resources.swap"), swap) : null,
    priority?.warning ? t(priority.agents ? "resources.priorityWarning" : "resources.priorityContainerWarning") : null,
    memory?.episode ? t("resources.memoryHigh") : null,
    low.length ? t("resources.diskLow") : null,
    stale,
  ].filter((value): value is string => Boolean(value));
  const level = meters.includes("var(--color-danger)") || low.some((volume) => volume.level === "critical") ? "danger"
    : meters.includes("var(--color-warning)") || unseen.length ? "warning" : null;
  const Arrow = open ? ChevronDown : ChevronUp;
  return (
    <button
      type="button"
      aria-expanded={open}
      data-resources-fold=""
      onClick={onToggle}
      className={`flex h-11 w-full items-center gap-3 border-t border-border ${LINE_EDGE} text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40`}
    >
      {/* On the baseline, the 8 px dot is centred on the capitals and digits beside it. */}
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate text-[11.5px] font-semibold text-primary">{t("rail.footerLabel")}</span>
        {level ? <span data-resources-attention={level} role={unseen.length ? "img" : undefined} aria-label={unseen.join(" · ") || undefined} className={`h-2 w-2 shrink-0 rounded-full ${level === "danger" ? "bg-danger" : "bg-warning"}`} /> : null}
      </span>
      {ram === null ? null : <span className="shrink-0 text-[11px] tabular-nums text-muted">{share(t("resources.ram"), ram)}</span>}
      {load === null ? null : <span className="shrink-0 text-[11px] tabular-nums text-muted">{share(t("resources.cpu"), load)}</span>}
      <Arrow className="h-4 w-4 shrink-0 text-muted" aria-hidden />
    </button>
  );
}

/** Kills one row for one named gesture through /api/runtime/hosts, which ends
    the host through the runtime when it still holds it and by process group
    otherwise, then retires the registry row. The server refuses a target the
    last snapshot did not list. Returns one explicit outcome for the row. */
type KillSessionOutcome =
  | { outcome: "killed" }
  | { outcome: "already-gone" }
  | { outcome: "refused"; reason: string };
type BulkKillOutcome = KillSessionOutcome & { target: string; label: string };

function bulkOutcomeText(item: BulkKillOutcome, t: ReturnType<typeof useLocale>["t"]): string {
  if (item.outcome === "killed") return t("resources.bulkOutcomeKilled");
  if (item.outcome === "already-gone") return t("resources.bulkOutcomeGone");
  return t("resources.bulkOutcomeRefused", { reason: item.reason });
}

async function killSession(
  session: ResourceSession,
  gesture: { intent: "row" | "idle" | "all"; includeSeat: boolean; idleHours?: number },
): Promise<KillSessionOutcome> {
  try {
    const res = await fetch("/api/runtime/hosts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "kill",
        target: session.target,
        /* The gesture travels with the request: the server re-reads the
           promises it makes (settled turn, quiet transcript, untouched
           orchestrator seat) instead of trusting the polled snapshot. */
        intent: gesture.intent,
        includeSeat: gesture.includeSeat,
        ...(gesture.intent === "idle" ? { idleHours: gesture.idleHours } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string; via?: string };
    if (res.ok) return json.via === "already-exited" ? { outcome: "already-gone" } : { outcome: "killed" };
    return { outcome: "refused", reason: json.error ?? String(res.status) };
  } catch (error) {
    return { outcome: "refused", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** What the memory meters above do not say: how much `/tmp` holds, and,
    during a memory pressure episode, the crossed thresholds and the temp
    cleanup that started. */
export function MemoryPressureLines({ pressure, density = "full" }: { pressure: MemoryPressure; density?: RailFooterDensity }) {
  const { t } = useLocale();
  const tmp = pressure.tmp;
  /* A tmpfs `/tmp` is memory: it is read against its size, with a bar. */
  const inMemory = !!tmp?.tmpfs && tmp.totalBytes > 0;
  const value = !tmp ? t("resources.tmpUnknown")
    : inMemory ? t("resources.usedOfTotal", { used: fmtBytes(tmp.usedBytes), total: fmtBytes(tmp.totalBytes) })
      : t("resources.tmpOnDisk", { amount: fmtBytes(tmp.usedBytes) });
  const hint = !tmp ? t("resources.tmpUnknownHint") : tmp.tmpfs ? t("resources.tmpTmpfsHint") : t("resources.tmpOnDiskHint");
  const share = tmp && inMemory ? (100 * tmp.usedBytes) / tmp.totalBytes : 0;
  const warnings = pressure.episode ? [
    ...(pressure.reasons.includes("swap") ? [t("resources.memorySwapHigh", { percent: String(pressure.swapWarnPercent) })] : []),
    ...(pressure.reasons.includes("tmp") ? [t("resources.memoryTmpHigh", { amount: `${(pressure.tmpWarnBytes / 1e9).toFixed(0)} GB` })] : []),
  ] : [];
  const color = pressure.episode && pressure.reasons.includes("tmp") ? "var(--color-warning)" : "var(--color-muted)";
  const state = pressure.episode ? "warning" : "ok";
  if (density !== "full") {
    const NOTE = "block break-words text-[10px] leading-[13px] text-warning";
    return (
      <div role={warnings.length ? "status" : undefined} data-memory-pressure={state} className={`${LINE_EDGE} -mt-1 pb-1`}>
        <span className="block" title={hint}>
          <MeterLine label="/tmp" value={value} percent={inMemory ? share : null} color={color} bar={inMemory} />
        </span>
        {warnings.length ? (
          <span data-meter-note="" className={NOTE} title={t("resources.memorySweep")}>{t("resources.memoryHigh")}: {warnings.join(" · ")}</span>
        ) : null}
      </div>
    );
  }
  return (
    <div role={warnings.length ? "status" : undefined} data-memory-pressure={state} className="px-3.5 pb-2 text-xs leading-relaxed">
      <div title={hint}>
        {inMemory
          ? <MemoryRow label="/tmp" usedPercent={share} color={color} note={value} />
          : <div className="flex items-baseline justify-between"><span className="text-[11px] font-semibold text-primary">/tmp</span><span className="text-[11px] tabular-nums text-muted">{value}</span></div>}
      </div>
      {warnings.length ? (
        <div className="mt-1.5 text-warning">
          <strong className="block">{t("resources.memoryHigh")}</strong>
          {warnings.map(warning => <div key={warning}>{warning}</div>)}
          <div>{t("resources.memorySweep")}</div>
        </div>
      ) : null}
    </div>
  );
}

function compactDiskVolumes(volumes: DiskVolume[]): DiskVolume[] {
  const parents = volumes.map((_, index) => index);
  const rootOf = (index: number) => {
    while (parents[index] !== index) index = parents[index]!;
    return index;
  };
  // Views of one filesystem can have different device IDs and probe at
  // different times. Distinct filesystems with identical capacity and close
  // free-space readings can also match this fallback.
  for (const [index, volume] of volumes.entries()) {
    const { totalBytes, freeBytes } = volume;
    const tolerance = Math.max(1024 ** 3, (totalBytes ?? 0) * 0.005);
    for (let earlier = 0; earlier < index; earlier++) {
      const other = volumes[earlier]!;
      const sameDevice = volume.volume && volume.volume === other.volume;
      const similarReading = totalBytes && totalBytes === other.totalBytes
        && freeBytes !== null && other.freeBytes !== null
        && Math.abs(freeBytes - other.freeBytes) <= tolerance;
      if (!sameDevice && !similarReading) continue;
      const earlierRoot = rootOf(earlier);
      const currentRoot = rootOf(index);
      parents[Math.max(earlierRoot, currentRoot)] = Math.min(earlierRoot, currentRoot);
    }
  }

  const filesystems = new Map<number, DiskVolume>();
  for (const [index, volume] of volumes.entries()) {
    const key = rootOf(index);
    const group = filesystems.get(key);
    if (!group) {
      filesystems.set(key, { ...volume });
      continue;
    }
    group.roles = [...new Set([...group.roles, ...volume.roles])];
    group.totalBytes ??= volume.totalBytes;
    if (volume.freeBytes !== null) group.freeBytes = Math.min(group.freeBytes ?? volume.freeBytes, volume.freeBytes);
    if (volume.level === "critical") group.level = "critical";
  }
  return [...filesystems.values()];
}

/** Low free space on a volume Delegatus writes to, while its episode lasts.
    Compact mode shows one line per filesystem, then what takes the space.
    Behind "Windows + priority", the tooltip carries the extra status. */
export function DiskPressureNotice({ pressure, density = "full" }: { pressure: DiskPressure; density?: RailFooterDensity }) {
  const { t } = useLocale();
  const low = pressure.volumes.filter((volume) => volume.level === "warning" || volume.level === "critical");
  if (!pressure.episode || low.length === 0) return null;
  const role = (name: string) => t(`resources.diskRole.${name}` as MessageKey);
  const rows = [...pressure.consumers].sort((a, b) => b.bytes - a.bytes).map(consumer => {
    const label = consumer.kind === "temp" ? t("resources.tempWithScratch") : role(consumer.kind);
    return `${label} ${fmtBytes(consumer.bytes)}`;
  });
  const consumers = rows.join(", ");
  const waiting = low.some((volume) => volume.level === "critical" && (volume.provisioning || volume.roles.includes("state")));
  const volumeText = (volume: DiskVolume) => `${volume.roles.map(role).join(" / ")}: ${t("resources.free", { amount: fmtBytes(volume.freeBytes ?? 0) })}`;
  if (density !== "full") {
    const NOTE = "block break-words text-[10px] leading-[13px] text-muted";
    const rest = [consumers ? `${t("resources.diskConsumers")} ${consumers}` : t("resources.diskMeasuring"), waiting ? t("resources.diskWaiting") : null].filter(Boolean).join(" · ");
    const notes = density === "line";
    const volumes = notes ? compactDiskVolumes(low) : low;
    return (
      <div
        role="status"
        data-disk-pressure
        aria-label={[t("resources.diskLow"), ...volumes.map(volumeText), rest].join(" · ")}
        className={`${LINE_EDGE} -mt-1 pb-1`}
      >
        {volumes.map((volume, index) => {
          const critical = volume.level === "critical";
          /* The bar fills by the share used, as RAM and swap do, so a fuller disk draws a longer bar; the reading beside it still names what is free. */
          const usedShare = volume.totalBytes ? 100 - (100 * (volume.freeBytes ?? 0)) / volume.totalBytes : null;
          return (
            <span key={`${index}:${volume.roles.join("/")}`} className="block" data-disk-level={volume.level} title={[t("resources.diskLow"), volumeText(volume), ...(notes ? [] : [rest])].join(" · ")}>
              <MeterLine
                label={t("resources.disk")}
                value={<span className={critical ? "text-danger" : "text-warning"}>{t("resources.free", { amount: fmtBytes(volume.freeBytes ?? 0) })}</span>}
                percent={usedShare}
                color={critical ? "var(--color-danger)" : "var(--color-warning)"}
                bar={usedShare !== null}
              />
            </span>
          );
        })}
        {density === "detail" && rows.length ? (
          <div className={NOTE} title={t("resources.diskConsumersHint")}>
            {rows.map(row => <div key={row}>{row}</div>)}
          </div>
        ) : null}
        {!notes ? null : consumers
          ? <span data-meter-note="" className={`-mt-0.5 ${NOTE}`} title={`${t("resources.diskConsumersHint")} ${consumers}`}>{t("resources.diskConsumers")} {consumers}</span>
          : <span data-meter-note="" className={`-mt-0.5 ${NOTE}`}>{t("resources.diskMeasuring")}</span>}
        {notes && waiting ? <span data-meter-note="" className={NOTE} title={t("resources.diskWaiting")}>{t("resources.diskWaitingShort")}</span> : null}
      </div>
    );
  }
  return (
    <div role="status" data-disk-pressure className="px-3.5 pb-2 text-xs leading-relaxed text-warning">
      <strong className="block">{t("resources.diskLow")}</strong>
      {low.map((volume, index) => (
        <div key={`${index}:${volume.roles.join("/")}`}>{volumeText(volume)}</div>
      ))}
      {consumers
        ? <div title={t("resources.diskConsumersHint")}>{t("resources.diskConsumers")}
          {rows.map(row => <div key={row}>{row}</div>)}
        </div>
        : <div>{t("resources.diskMeasuring")}</div>}
      {waiting ? <div>{t("resources.diskWaiting")}</div> : null}
    </div>
  );
}

/** The "Agent sessions" dialog. Exported for the DOM test, which drives the
    rows and the bulk buttons without waiting on the rail's poll. */
export function CleanupPanel({
  sessions,
  now,
  sessionsStale = false,
  sessionsCapturedAt = null,
  viewer = null,
  background,
  onRefresh,
  onClose,
  onWorktrees,
  worktreeSweep,
}: {
  sessions: ResourceSession[];
  /** Unix seconds of the snapshot poll — the render-stable "now" for idle-age math. */
  now: number;
  /** The rows come from an earlier capture a failed refresh fell back on. */
  sessionsStale?: boolean;
  sessionsCapturedAt?: string | null;
  /** Delegatus's own processes, listed without any kill control. */
  viewer?: ResourcesViewer | null;
  /** Delegatus's background maintenance and each job's last result. */
  background?: ResourcesPayload["background"];
  onRefresh: () => Promise<void>;
  onClose: () => void;
  onWorktrees?: () => void;
  worktreeSweep?: ResourcesPayload["worktreeSweep"];
}) {
  const { t } = useLocale();
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [armed, setArmed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bulkHours, setBulkHours] = useState<(typeof BULK_HOURS)[number]>(2);
  const [bulkBusy, setBulkBusy] = useState(false);
  /* The nuke: a two-step arm before it force-kills every agent host, live ones
     included. Any other kill action disarms it, so a stray tap can't fire it. */
  const [killAllArmed, setKillAllArmed] = useState(false);
  const [killAllBusy, setKillAllBusy] = useState(false);
  const [bulkOutcomes, setBulkOutcomes] = useState<BulkKillOutcome[] | null>(null);
  /* Orchestrator seats the operator ticked into the bulk kills. The server asks
     for the same opt-in per kill, so an untouched seat survives either way. */
  const [tickedSeats, setTickedSeats] = useState<Set<string>>(new Set());

  const markBusy = (target: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(target);
      else next.delete(target);
      return next;
    });

  const killOne = async (session: ResourceSession) => {
    setError(null);
    setBulkOutcomes(null);
    setKillAllArmed(false);
    markBusy(session.target, true);
    try {
      /* A per-row kill is the explicit gesture the seat rule asks for. */
      const outcome = await killSession(session, { intent: "row", includeSeat: true });
      if (outcome.outcome === "refused") setError(outcome.reason);
      await onRefresh();
    } finally {
      markBusy(session.target, false);
      setArmed(null);
    }
  };

  const killEach = async (targets: ResourceSession[], intent: "idle" | "all", idleHours?: number) => {
    const outcomes: NonNullable<typeof bulkOutcomes> = [];
    for (const session of targets) {
      markBusy(session.target, true);
      const outcome = await killSession(session, {
        intent,
        includeSeat: tickedSeats.has(session.target),
        ...(idleHours === undefined ? {} : { idleHours }),
      });
      outcomes.push({ target: session.target, label: session.title ?? session.target, ...outcome });
    }
    setBulkOutcomes(outcomes);
    await onRefresh();
  };

  const killBulk = async () => {
    const targets = idleKillTargets(sessions, bulkHours, now, tickedSeats);
    if (targets.length === 0 || bulkBusy) return;
    setError(null);
    setKillAllArmed(false);
    setBulkBusy(true);
    try {
      await killEach(targets, "idle", bulkHours);
    } finally {
      setBusy(new Set());
      setBulkBusy(false);
    }
  };

  /* Force-kills every listed host, live included — the clean-slate nuke.
     Sequential, like killBulk, so window renumbering between kills never
     misaddresses a pane (each kill re-verifies the recorded pane pid or host
     identity server-side). Only the viewer's own hosts are in this list, so
     work shells, the viewer, the runtime host and the account-migration
     workers are never in reach; a live orchestrator seat needs its tick. */
  const killAll = async () => {
    const targets = bulkKillTargets(sessions, tickedSeats);
    if (targets.length === 0 || killAllBusy) return;
    setError(null);
    setKillAllBusy(true);
    try {
      await killEach(targets, "all");
    } finally {
      setBusy(new Set());
      setKillAllBusy(false);
      setKillAllArmed(false);
    }
  };

  const toggleSeat = (target: string) =>
    setTickedSeats((prev) => {
      const next = new Set(prev);
      if (next.has(target)) next.delete(target);
      else next.add(target);
      return next;
    });

  const counts = resourceCounts(sessions, bulkHours, now);
  const bulkCount = idleKillTargets(sessions, bulkHours, now, tickedSeats).length;
  const killAllCount = bulkKillTargets(sessions, tickedSeats).length;

  return (
    <div data-resources-panel className={`fixed bottom-3 left-1/2 ${Z.modal} flex w-[min(430px,calc(100vw-16px))] -translate-x-1/2 flex-col rounded-[12px] border border-border bg-card shadow-2 sm:absolute sm:bottom-1 sm:left-full sm:ml-2 sm:translate-x-0`}>
      {/* The stale mark lives in the header, which never scrolls: a banner at
          the top of the list scrolled away and left the counts, the rows and
          the bulk controls reading as a current capture (#2110). */}
      <header className="border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
        <span className="text-[12.5px] font-bold">{t("resources.title")}</span>
        {sessions.length ? (
          <span className="text-[11px] tabular-nums text-muted" data-testid="resources-counts">
            {t("resources.hostsN", { count: counts.hosts })}
            {" · "}
            {t("resources.idleN", { n: counts.idle })}
            {" · "}
            {t("resources.total", { amount: fmtBytes(counts.bytes) })}
          </span>
        ) : null}
        <button
          type="button"
          aria-label={t("resources.close")}
          onClick={onClose}
          className="ml-auto inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0 sm:min-w-0"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
        </div>
        {sessionsStale ? (
          <div
            className="mt-1.5 rounded-[8px] border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-[11px] font-semibold text-warning"
            data-testid="resources-sessions-stale"
          >
            {sessionsCapturedAt
              ? t("resources.sessionsStale", { age: fmtAge(Date.parse(sessionsCapturedAt) / 1000) })
              : t("resources.sessionsUnavailable")}
          </div>
        ) : null}
      </header>
      <div className="max-h-[min(420px,60vh)] overflow-y-auto py-1">
        {onWorktrees ? <button type="button" data-open-worktrees="" onClick={onWorktrees}
          className="block min-h-[44px] w-full border-b border-border px-3 py-3 text-left text-xs hover:bg-sunken sm:min-h-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          <span className="font-semibold">{t("worktrees.title")} →</span>
          {worktreeSweep ? <span className="mt-1 block text-muted">{t("worktrees.aggregate", {
            n: Object.values(worktreeSweep.keptCounts).reduce((sum, count) => sum + (count ?? 0), 0),
            size: fmtBytes(Object.values(worktreeSweep.keptBytes).reduce((sum, bytes) => sum + (bytes ?? 0), 0)),
          })}</span> : null}
        </button> : null}
        {sessions.length === 0 ? (
          sessionsStale ? null : <div className="px-3 py-4 text-center text-[12px] text-muted">{t("resources.empty")}</div>
        ) : (
          sessions.map((session) => (
            <SessionRow
              key={session.target}
              session={session}
              stale={sessionsStale}
              busy={busy.has(session.target)}
              armed={armed === session.target}
              seatTicked={tickedSeats.has(session.target)}
              onToggleSeat={() => toggleSeat(session.target)}
              onArm={() => setArmed(session.target)}
              onKill={() => void killOne(session)}
            />
          ))
        )}
        {background ? <BackgroundWorkSection work={background} now={now} /> : null}
        {viewer ? <ViewerSection viewer={viewer} /> : null}
      </div>
      <footer className="flex items-center gap-2 border-t border-border px-3 py-2">
        <span className="text-[11px] text-muted">{t("resources.bulkLabel")}</span>
        <select
          value={bulkHours}
          onChange={(event) => setBulkHours(Number(event.target.value) as (typeof BULK_HOURS)[number])}
          className="min-h-[44px] min-w-[44px] rounded-[8px] border border-border bg-canvas px-1.5 py-1 text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0 sm:min-w-0"
        >
          {BULK_HOURS.map((hours) => (
            <option key={hours} value={hours}>
              {t("resources.hoursN", { n: hours })}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={bulkBusy || bulkCount === 0}
          title={bulkCount === 0 ? t("resources.bulkNone") : undefined}
          onClick={() => void killBulk()}
          className="ml-auto inline-flex min-h-[44px] items-center rounded-[8px] border border-danger/40 px-2.5 py-1 text-[11px] font-semibold text-danger hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/40 sm:min-h-0"
        >
          {t("resources.bulkKill")}
          {bulkCount ? ` (${bulkCount})` : ""}
        </button>
      </footer>
      <div className="flex items-center gap-2 border-t border-border px-3 py-2">
        <span className="text-[13px] leading-none text-danger" aria-hidden>
          ⚠
        </span>
        <span className="min-w-0 flex-1 truncate text-[10.5px] text-muted" title={t("resources.killAllHint")}>
          {t("resources.killAllHint")}
        </span>
        <button
          type="button"
          disabled={killAllBusy || killAllCount === 0}
          title={killAllCount === 0 ? t("resources.killAllNone") : t("resources.killAllHint")}
          onClick={() => (killAllArmed ? void killAll() : setKillAllArmed(true))}
          className={[
            "inline-flex min-h-[44px] shrink-0 items-center rounded-[8px] border px-2.5 py-1 text-[11px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/40 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-0",
            killAllArmed ? "border-danger bg-danger text-white" : "border-danger/40 text-danger hover:bg-danger/10",
          ].join(" ")}
        >
          {killAllArmed
            ? t("resources.killAllConfirm", { n: killAllCount })
            : t("resources.killAll") + (killAllCount ? ` (${killAllCount})` : "")}
        </button>
      </div>
      {error ? <div className="border-t border-border px-3 py-1.5 text-[11px] font-semibold text-danger">{error}</div> : null}
      {bulkOutcomes ? (
        <div className="border-t border-border px-3 py-2 text-[10.5px]">
          <div className="font-semibold text-primary" data-testid="bulk-kill-summary">
            {t("resources.bulkSummary", {
              killed: bulkOutcomes.filter((item) => item.outcome === "killed").length,
              gone: bulkOutcomes.filter((item) => item.outcome === "already-gone").length,
              refused: bulkOutcomes.filter((item) => item.outcome === "refused").length,
            })}
          </div>
          <ul className="mt-1 space-y-0.5 text-muted">
            {bulkOutcomes.map((item) => (
              <li key={item.target} data-testid="bulk-kill-outcome">
                {item.label}
                {" · "}
                {bulkOutcomeText(item, t)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function viewerAmount(viewer: ResourcesViewer, t: ReturnType<typeof useLocale>["t"]): string {
  return fmtBytes(viewer.rssBytes) + (viewer.swapBytes > 0 ? " " + t("resources.swapShare", { amount: fmtBytes(viewer.swapBytes) }) : "");
}

const VIEWER_ROLE_COPY = {
  server: "resources.viewerServer",
  "runtime-host": "resources.viewerRuntimeHost",
  worker: "resources.viewerWorker",
} as const;

/** Delegatus's own processes (#1817). Listed so every capacity judgement sees
    the memory the release itself holds; no row carries a kill control, since
    ending any of them ends Delegatus itself. */
function ViewerSection({ viewer }: { viewer: ResourcesViewer }) {
  const { t } = useLocale();
  return (
    <section className="mt-1 border-t border-border px-3 pb-1 pt-2" data-testid="resources-viewer-section" aria-label={t("resources.viewerTitle")}>
      <div className="flex items-baseline gap-2">
        <span className="text-[11.5px] font-bold text-primary">{t("resources.viewerTitle")}</span>
        <span className="ml-auto shrink-0 text-[11px] font-bold tabular-nums">{viewerAmount(viewer, t)}</span>
      </div>
      <p className="mt-0.5 text-[10.5px] leading-snug text-muted">{t("resources.viewerHint")}</p>
      <ul className="mt-1">
        {viewer.processes.map((item) => (
          <li
            key={item.pid}
            className="flex items-baseline gap-2 py-0.5"
            data-testid="resources-viewer-process"
            title={[item.name, "pid " + item.pid, t("resources.procs", { count: item.procCount })].join(" · ")}
          >
            <span className="min-w-0 flex-1 truncate text-[11px]">
              <span className="font-semibold">{t(VIEWER_ROLE_COPY[item.role])}</span>
              {item.role === "worker" ? <span className="text-muted">{" · " + item.name}</span> : null}
            </span>
            <span className="shrink-0 text-right text-[11px] tabular-nums text-muted">
              {fmtBytes(item.rssBytes)}
              {item.swapBytes > 0 ? " " + t("resources.swapShare", { amount: fmtBytes(item.swapBytes) }) : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Last two path segments — enough to recognize a worktree or project dir. */
function tailPath(dir: string): string {
  const parts = dir.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || dir;
}

/** Badge copy for the ownership the payload reported. */
const OWNERSHIP_COPY = {
  owned: { label: "resources.hostOwned", hint: "resources.hostOwnedHint", tone: "border-border text-muted" },
  released: { label: "resources.hostReleased", hint: "resources.hostReleasedHint", tone: "border-warning/50 text-warning" },
  orphaned: { label: "resources.hostOrphaned", hint: "resources.hostOrphanedHint", tone: "border-danger/50 text-danger" },
} as const;

function SessionRow({
  session,
  stale = false,
  busy,
  armed,
  seatTicked,
  onToggleSeat,
  onArm,
  onKill,
}: {
  session: ResourceSession;
  /** The row comes from an earlier capture a failed refresh fell back on. */
  stale?: boolean;
  busy: boolean;
  armed: boolean;
  seatTicked: boolean;
  onToggleSeat: () => void;
  onArm: () => void;
  onKill: () => void;
}) {
  const { t } = useLocale();
  const tint = engineTintOf(session.engine ?? "");
  const structured = isStructuredHost(session);
  const live = session.activity === "live" || session.turnBusy === true;
  const hostConflict = session.hostConflict === true;
  const lastActive = session.lastActiveAt !== null ? Date.parse(session.lastActiveAt) / 1000 : null;
  const ownership = session.ownership ? OWNERSHIP_COPY[session.ownership] : null;
  /* Role, stage and model are what tell two lanes of the same pipeline apart;
     the project and the idle age follow, as they did for panes. */
  const detail = [
    session.role,
    session.stage,
    session.model ? modelDisplayName(session.engine ?? "", session.model) : null,
    session.project,
  ].filter((value): value is string => Boolean(value));
  /* Live rows keep the kill button locked; the first click only arms it and a
     second, now-red click actually kills — a guard against taking down an
     agent mid-turn with one stray tap. */
  const needsArm = live && !armed;
  return (
    <div
      className={`px-3 py-1.5 hover:bg-canvas ${stale ? "opacity-70" : ""}`}
      data-testid={structured ? "resource-host-row" : "resource-pane-row"}
      data-target={session.target}
      data-stale={stale ? "true" : undefined}
    >
      {/* The chips take a second line under the title. The panel is never
          wider than 430 px, and in one line the ownership badge and the seat
          tick left an orchestrator's title 8 px in Ukrainian and pushed Kill
          out of the panel on a phone. */}
      <div className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1">
        {/* A stale row's activity is what it was at capture time; a green dot
            would claim a turn nobody has seen running since. The kill guard
            above still reads it, so a host that was live then stays armed. */}
        <span className={`h-2 w-2 shrink-0 rounded-full ${stale ? "border border-strong" : activityDot(session.activity ?? "idle")}`} />
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold"
          style={{ backgroundColor: tint.soft, color: tint.color }}
        >
          {session.engine === "codex" ? "Codex" : session.engine === "claude" ? "Claude" : session.engine === "copilot" ? "Copilot" : session.engine === "antigravity" ? "Antigravity" : "?"}
        </span>
        <span
          className="min-w-0 flex-1"
          data-resource-title
          title={[session.cwd, session.target, t("resources.procs", { count: session.procCount })].filter(Boolean).join(" · ")}
        >
          <span className="block truncate text-[12px] font-semibold">
            {hostConflict
              ? t("resources.hostConflict")
              : session.title ?? (session.cwd ? tailPath(session.cwd) : t(structured ? "resources.hostUntitled" : "resources.orphan"))}
          </span>
          <span className="block truncate text-[10.5px] text-muted">
            {hostConflict
              ? t("resources.hostConflictHint") + " · "
              : structured
                ? (detail.length ? detail.join(" · ") + " · " : "")
                : session.title === null ? t("resources.orphan") + " · " : session.project ? session.project + " · " : ""}
            {lastActive !== null ? fmtAge(lastActive) : session.target}
            {session.turnBusy === true ? " · " + t("resources.hostBusy") : ""}
          </span>
        </span>
        {stale || ownership || session.seat === true || (structured && (session.seat === null || session.seat === undefined)) ? (
          <span className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 col-start-3 row-start-2">
        {stale ? (
          <span
            className="shrink-0 rounded-full border border-warning/50 bg-warning/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-warning"
            data-testid="resource-row-stale"
            title={t("resources.rowStaleHint")}
          >
            {t("resources.rowStale")}
          </span>
        ) : null}
        {ownership ? (
          <span
            className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold ${ownership.tone}`}
            title={t(ownership.hint)}
          >
            {t(ownership.label)}
          </span>
        ) : null}
        {session.seat === true ? (
          <label className="flex shrink-0 items-center gap-1 text-[9.5px] font-semibold text-muted" title={t(seatKey(session.project, "resources.hostSeatTick"))}>
            <input
              type="checkbox"
              checked={seatTicked}
              onChange={onToggleSeat}
              aria-label={t(seatKey(session.project, "resources.hostSeatTick"))}
              className="h-3 w-3 accent-[var(--color-danger)]"
            />
            {t(seatKey(session.project, "resources.hostSeat"))}
          </label>
        ) : structured && (session.seat === null || session.seat === undefined) ? (
          <span
            className="shrink-0 rounded-full border border-warning/50 px-1.5 py-0.5 text-[9.5px] font-semibold text-warning"
            title={t("resources.hostSeatUnknownHint")}
          >
            {t("resources.hostSeatUnknown")}
          </span>
        ) : null}
          </span>
        ) : null}
        <span className="col-start-4 row-start-1 shrink-0 text-right">
          <span className="block text-[11.5px] font-bold tabular-nums">{fmtBytes(session.rssBytes)}</span>
          {session.swapBytes > 0 ? (
            <span className="block text-[10px] tabular-nums text-muted">
              {t("resources.swapShare", { amount: fmtBytes(session.swapBytes) })}
            </span>
          ) : null}
        </span>
        <button
          type="button"
          disabled={busy}
          aria-disabled={needsArm || busy}
          title={live ? t("resources.killLiveHint") : t(structured ? "resources.killHostHint" : "resources.killHint")}
          onClick={() => (needsArm ? onArm() : onKill())}
          className={[
            "inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[8px] border px-2 py-1 text-[11px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/40 col-start-5 row-start-1 sm:min-h-0 sm:min-w-0",
            busy ? "cursor-wait opacity-50" : "",
            armed
              ? "border-danger bg-danger text-white"
              : needsArm
                ? "border-border text-muted opacity-60 hover:opacity-90"
                : "border-danger/40 text-danger hover:bg-danger/10",
          ].join(" ")}
        >
          {armed ? t("resources.confirm") : t("resources.kill")}
        </button>
      </div>
    </div>
  );
}
