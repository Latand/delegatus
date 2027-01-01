"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";

import { CleanupPanel, DiskLines, DiskPressureNotice, MemoryPressureNotice, MeterLines, readingsInWords, type ResourcePanelProps, resourcesStaleReason, useResources } from "../ResourcesFooter";
import { WorktreeDrilldown } from "../resources/WorktreeDrilldown";
import { useOutsidePress } from "./useFlyout";

/**
 * The machine under the accounts: memory, the processor and swap, a line and a
 * bar each, and the disk too while its free space is short. A press opens the
 * window of agent sessions, where they are stopped and where the background
 * work and the worktrees are.
 */
export function SystemReadings({ host }: { host: HTMLElement | null }) {
  const { announcement, panel } = useResources();
  return <>{announcement}{panel && <DesktopReadings {...panel} host={host} />}</>;
}

function DesktopReadings({ host, snap, reload, readings, warnings, status }: ResourcePanelProps & { host: HTMLElement | null }) {
  const { t } = useLocale();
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
  const { sessions, viewer, diskPressure: disk } = snap.data;
  const memory = readings.memoryWarning ? t("resources.memoryHigh") : null;
  const stale = resourcesStaleReason(t, snap);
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
        <DiskLines volumes={readings.lowDisk} />
      </button>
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
              summary={warnings.length ? (
                <section data-system-warnings="" className="border-b border-border px-3 py-1">
                  {readings.memoryWarning ? <MemoryPressureNotice pressure={readings.notice} /> : null}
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
