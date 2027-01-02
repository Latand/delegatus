"use client";

import { useSeatLocale } from "@/hooks/useSeatLocale";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useAnchoredBox } from "@/components/feed/SpeakMenu";
import { useModalLayer } from "@/components/modalLayer";
import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";

import { SeatTickActions, SeatTickBody, SeatTickDot, useSeatTickDraft, useSeatTickPage } from "./SeatTickBody";
import { onSeatTickPanelRequest, takePendingSeatTickPanel } from "./openSeatTick";
import { SeatTickSwitch } from "./SeatTickSwitch";
import { seatTickReading } from "./seatTickView";
import { useSeatTickSettings, type SeatTickSettingsRead } from "./useSeatTickSettings";
import { Z } from "@/components/layers";

/*
 * The seat tick beside the orchestrator's own controls (#1681).
 *
 * One control in the incumbent row, immediately before Rotate, so it appears
 * in both hosts of that row — the dock at every width and the kanban seat's
 * inline header — from one mount. It is the switch with four stops
 * (`SeatTickSwitch`): the thumb's word is the configured schedule, the 6 px dot
 * outside the pill is the actual state, and the whole closed summary rides the
 * `title` and the value text. A press that does not move opens the popover
 * below, as the chip did; a drag changes the stop.
 *
 * The popover is PORTALLED to the body at fixed coordinates. It has to be: the
 * kanban seat clips its panel with `overflow: hidden` and the dock is 360 px at
 * its floor, so an in-flow popover is clipped in both hosts — the same failure
 * `SpeakMenu` was moved out of the feed for, which is why the placement math
 * here is that module's rather than a second copy.
 */

const POPOVER_WIDTH = 320;

/* Memoised: the header row it rides in re-renders on every transcript update
   of the seat conversation, and none of that reaches this control's props. It
   re-renders on its own reads (a poll each minute) and its own state. */
export const SeatTickChip = memo(function SeatTickChip({ project, projectName, className = "", carried = null, onOpenChange, face = "switch" }: {
  project: string;
  projectName: string;
  className?: string;
  /** A summary that came with the caller's own read (the Legatus screen): the chip then makes no closed-state read or poll of its own. */
  carried?: SeatTickSettingsAnswer | null;
  /** Told when this chip's popover opens or closes, so a list can hold its order while one is open. */
  onOpenChange?: (open: boolean) => void;
  /** `button`: the schedule as a plain button that opens the same popover, for
      a row of settings that names the tick beside it. */
  face?: "switch" | "button";
}) {
  const { t } = useSeatLocale(project);
  /* WHICH project's popover is open, rather than whether one is: a project
     switch under an open popover would otherwise leave it describing the
     previous project's tick for a round-trip, and this closes it in render. */
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === project;
  const anchorRef = useRef<HTMLDivElement>(null);
  const summary = useSeatTickSettings(project, true, "summary", carried);
  const panel = useSeatTickSettings(project, open);
  // A refused move on the closed control opens this panel with its reason.
  // The next panel edit owns its own receipt and clears that earlier refusal.
  const panelRead: SeatTickSettingsRead = {
    ...panel,
    error: panel.error ?? summary.error,
    errorScope: panel.error ? panel.errorScope : summary.errorScope,
    clearError() { summary.clearError(); panel.clearError(); },
    save(change) { summary.clearError(); return panel.save(change); },
    saveAfter(build) { summary.clearError(); return panel.saveAfter(build); },
  };
  const read = open && panel.answer ? panelRead : summary;
  const now = Date.now();
  const reading = seatTickReading(read, now, t);

  /* The list this chip stands in holds its order while the popover is open. */
  useEffect(() => {
    onOpenChange?.(open);
    return () => { if (open) onOpenChange?.(false); };
  }, [open, onOpenChange]);

  /* The board's tick notice card asks for this project's panel. A seat that was
     folded unfolds first, and this chip mounts with it: the request is claimed
     on mount as well as on arrival. */
  const answer = useCallback(() => {
    /* The popover leaves with its chip, so a chip scrolled out of view under
       the card that asked would close it again at once. */
    anchorRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    setOpenFor(project);
  }, [project]);
  useEffect(() => {
    if (takePendingSeatTickPanel(project)) answer();
    return onSeatTickPanelRequest((target) => {
      if (target === project && takePendingSeatTickPanel(project)) answer();
    });
  }, [project, answer]);

  return (
    <>
      {face === "button" ? (
        <div ref={anchorRef} className={`inline-flex min-w-0 ${className}`}>
          <button
            type="button"
            data-seat-tick-chip={reading.state}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={t("seatTick.chipAria", { line: reading.line })}
            title={reading.line}
            onClick={() => setOpenFor((previous) => (previous === project ? null : project))}
            className="inline-flex h-6 min-w-0 items-center gap-1.5 rounded-control border border-border bg-card px-2 text-caption font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <SeatTickDot tone={reading.tone} />
            <span data-seat-tick-face className="truncate tabular-nums">{reading.chip}</span>
          </button>
        </div>
      ) : (
        <SeatTickSwitch
          anchorRef={anchorRef}
          read={read}
          reading={reading}
          now={now}
          surface="desktop"
          open={open}
          onOpen={() => setOpenFor((previous) => (previous === project ? null : project))}
          onRefused={() => setOpenFor(project)}
          className={className}
        />
      )}
      {open ? (
        <SeatTickPopover
          anchorRef={anchorRef}
          project={project}
          projectName={projectName}
          read={panelRead}
          onClose={() => setOpenFor(null)}
        />
      ) : null}
    </>
  );
});

function SeatTickPopover({ anchorRef, project, projectName, read, onClose }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  project: string;
  projectName: string;
  read: SeatTickSettingsRead;
  onClose: () => void;
}) {
  const { t } = useSeatLocale(project);
  const rootRef = useRef<HTMLDivElement>(null);
  const state = useSeatTickDraft(read);
  /* The page shown, from the root list down to one section. The popover is
     its own scroller, so a page change puts it back at its top. */
  const { page, setPage } = useSeatTickPage(useCallback(() => rootRef.current, []), useCallback(() => rootRef.current, []));
  /* `onScreen` is consumed, not dropped (`SpeakAlert`'s reason, #1030): this
     popover deliberately does not lock body scroll, so the surface underneath
     it scrolls while it is open, and the placement math CLAMPS a scrolled-away
     anchor back to the viewport edge rather than following it off. Clamped
     there it is a 320 px panel pointing at nothing. */
  const { style, onScreen } = useAnchoredBox(anchorRef, rootRef, POPOVER_WIDTH);
  /* Escape, the Tab trap and focus return are the layer's, as they are for
     every other dialog here. Body scroll is NOT locked: this popover hangs off
     a row inside a scrolling panel, and locking the page under it would freeze
     the surface the operator is reading. */
  /* Escape steps back from a section's page and closes the root list. */
  const back = useCallback(() => setPage("root"), [setPage]);
  useModalLayer({ containerRef: rootRef, onClose: page === "root" ? onClose : back, lockScroll: false });

  /* The one thing the layer does not answer: a pointer outside. A pointerdown
     on the chip itself is left alone so a second click toggles it shut. */
  useEffect(() => {
    const away = (event: Event) => {
      const target = event.target as Node | null;
      if (rootRef.current?.contains(target ?? null) || anchorRef.current?.contains(target ?? null)) return;
      /* Turbo's confirmation is portalled to the body but opened from here. */
      if ((target as Element | null)?.closest?.("[data-turbo-scrim]")) return;
      onClose();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [anchorRef, onClose]);

  /* Gone with its chip. Closing rather than hiding, so the layer, the outside
     listener and the focus return all unwind the way Escape unwinds them. */
  useEffect(() => {
    if (!onScreen) onClose();
  }, [onScreen, onClose]);

  if (typeof document === "undefined" || !onScreen) return null;
  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="false"
      aria-label={t("seatTick.dialogAria", { project: projectName })}
      tabIndex={-1}
      data-seat-tick-popover={project}
      style={style}
      className={`fixed ${Z.popover} flex max-h-[70vh] w-80 max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-surface border border-border bg-card shadow-2 outline-none`}
    >
      <SeatTickBody
        project={project}
        projectName={projectName}
        read={read}
        state={state}
        surface="desktop"
        page={page}
        onPage={setPage}
        actions={state.dirty || (read.error && read.errorScope !== "turbo") ? <SeatTickActions read={read} state={state} surface="desktop" /> : null}
        onOpenedCard={onClose}
      />
    </div>,
    document.body,
  );
}
