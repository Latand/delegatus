"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Z } from "../layers";
import { useModalLayer } from "../modalLayer";

/** The window the sidebar's own actions open: New agent and New project. Focus goes back to the control that opened it. */
export function NavWindow({ title, marker, onClose, children }: { title: string; marker: string; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useModalLayer({ containerRef: panel, onClose });
  /* After the layer took the focus: the window opens on its first field. */
  useEffect(() => { panel.current?.querySelector<HTMLElement>("textarea, input")?.focus({ preventScroll: true }); }, []);
  return createPortal(
    <div className={`fixed inset-0 ${Z.modal} grid place-items-center overflow-y-auto p-4`} data-nav-window-layer={marker}>
      <div aria-hidden className="fixed inset-0 bg-canvas opacity-70" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-nav-window={marker}
        className="relative flex w-[440px] max-w-full flex-col gap-3 rounded-surface border border-border bg-raised p-4 shadow-2 outline-none"
      >
        <h2 className="text-title font-semibold">{title}</h2>
        {children}
      </div>
    </div>,
    document.body,
  );
}
