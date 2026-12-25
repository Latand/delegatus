"use client";

import { X } from "lucide-react";
import { useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { AccountRowsSkeleton } from "@/components/skeletons";
import type { PartFailure } from "@/lib/client/part";
import { useLocale } from "@/lib/i18n";

import { LoadFailure } from "./LoadFailure";

/** What a part shows inside a frame that is already there. */
export function LateBody({ failure }: { failure: PartFailure | null }) {
  return failure ? <LoadFailure failure={failure} className="my-6" /> : <AccountRowsSkeleton rows={6} />;
}

/**
 * The frame of a dialog whose contents are still downloading: full screen on a
 * phone, the dialog's own box (`box`) above it. It holds the keyboard as the
 * dialog will: focus moves in, Tab stays in, Escape and × close it.
 */
export function LateDialog({ title, onClose, failure, box, overlay = false, inCard = false }: {
  title: string;
  onClose: () => void;
  failure: PartFailure | null;
  /** The size of the dialog that is coming, as `sm:` classes. */
  box: string;
  overlay?: boolean;
  /** Drawn by a board card: presses and keys stay out of the card's drag, open and moves. Escape and Tab are read on the window, so they pass. */
  inCard?: boolean;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  useModalLayer({ containerRef: ref, onClose, manageFocus: false });
  /* The opener gets focus back while this frame leaves, ahead of any effect of
     the dialog that replaces it: that one then remembers the opener, and gives
     focus back to it when it closes. */
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus({ preventScroll: true });
    return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  /* The pressed Retry leaves with the failure; the keyboard stays in the frame. */
  const failed = failure !== null;
  useLayoutEffect(() => {
    const frame = ref.current;
    if (frame && !frame.contains(document.activeElement)) frame.focus({ preventScroll: true });
  }, [failed]);
  const keep = inCard ? {
    onPointerDown: (event: PointerEvent) => event.stopPropagation(),
    onClick: (event: MouseEvent) => event.stopPropagation(),
    onKeyDown: (event: KeyboardEvent) => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); },
  } : null;
  return createPortal(
    <div {...keep} className={`fixed inset-0 ${overlay ? Z.overlay : Z.modal} flex items-center justify-center bg-black/40 sm:p-8`} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} aria-busy={!failed} tabIndex={-1} data-late-dialog=""
        className={`flex h-full w-full flex-col overflow-hidden bg-canvas text-primary shadow-2 outline-none max-sm:pt-[env(safe-area-inset-top)] sm:rounded-[12px] sm:border sm:border-border ${box}`}>
        <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-raised pl-4 pr-1">
          <span className="min-w-0 flex-1 truncate text-title font-bold text-primary">{title}</span>
          <button type="button" aria-label={t("common.close")} onClick={onClose} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-sunken hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            <X className="h-5 w-5" aria-hidden />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4"><LateBody failure={failure} /></div>
      </div>
    </div>,
    document.body,
  );
}
