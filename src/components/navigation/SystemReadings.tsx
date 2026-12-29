"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";

import { CleanupPanel, DiskLines, DiskPressureNotice, lowDiskVolumes, MemoryPressureNotice, MeterLines, readingsInWords, resourcesStaleReason, resourceMeters, useResources } from "../ResourcesFooter";
import { WorktreeDrilldown } from "../resources/WorktreeDrilldown";
import { useOutsidePress } from "./useFlyout";

/**
 * The machine under the accounts: memory, the processor and swap, a line and a
 * bar each, and the disk too while its free space is short. A press opens the
 * window of agent sessions, where they are stopped and where the background
 * work and the worktrees are.
 */
export function SystemReadings({ host }: { host: HTMLElement | null }) {
  const { t } = useLocale();
  const { snap, reload } = useResources();
  const status = useId();
  const [open, setOpen] = useState<"sessions" | "worktrees" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useOutsidePress(open === "sessions", "[data-engine-panel=\"memory\"], [data-system-readings]", () => setOpen(null));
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
  const { sessions, viewer, diskPressure: disk } = snap.data;
  const readings = resourceMeters(snap.data);
  const memory = readings.memoryWarning ? t("resources.memoryHigh") : null;
  const stale = resourcesStaleReason(t, snap);
  const low = lowDiskVolumes(disk);
  /* What the lines show by colour alone, for the reader the colour says nothing to. */
  const warnings = [memory, low.length ? t("resources.diskLow") : null].filter((text) => text !== null);
  return (
    <div className="-mx-2 shrink-0 border-t border-border px-2 pt-1">
      <button
        ref={trigger}
        type="button"
        data-system-readings=""
        aria-haspopup="dialog"
        aria-expanded={open !== null}
        aria-label={t("resources.openAria")}
        aria-describedby={status}
        title={[...warnings, readingsInWords(t, snap)].join(" · ")}
        onClick={() => setOpen((value) => (value ? null : "sessions"))}
        className="block w-full rounded-[7px] px-2 text-left hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <MeterLines data={snap.data} readings={readings} attention={[memory, stale].filter(Boolean).join(" · ") || null} />
        <DiskLines volumes={low} />
      </button>
      <span id={status} role="status" className="sr-only">{warnings.join(". ")}</span>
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
              /* A shortage in words, above the sessions, the background work and the worktrees that can end it. */
              summary={readings.notice || low.length ? (
                <section data-system-warnings="" className="border-b border-border px-3 py-1">
                  {readings.notice ? <MemoryPressureNotice pressure={readings.notice} /> : null}
                  {disk ? <DiskPressureNotice pressure={disk} merged /> : null}
                </section>
              ) : null}
            />
          </div>
        ),
        host,
      ) : null}
    </div>
  );
}
