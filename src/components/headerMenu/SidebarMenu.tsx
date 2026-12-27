"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { MoreHorizontal } from "../icons";
import { Z } from "../layers";
import { HeaderMenuPanel } from "./HeaderMenu";

const SQUARE = "grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

/**
 * The desktop sidebar's one overflow menu (issue #1819), laid out as the
 * operator's mix of the header-menu variants (docs/design/header-menu.md):
 * `HeaderMenuPanel` draws it; this owns the trigger and the dismissal.
 */
export function SidebarMenu({ project }: { project: string | null }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    /* A page of the menu holds focus when it closes, so the keyboard comes back to ⋯. */
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    /* pointerdown, like the QR popover's own dismissal: the QR panel opens
       INSIDE this menu, so a click on it is a click inside and the menu stays. */
    const onDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  const close = useCallback(() => setOpen(false), []);
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        data-rail-menu=""
        aria-expanded={open}
        aria-haspopup="menu"
        title={t("rail.menu")}
        aria-label={t("rail.menu")}
        className={`${SQUARE} ${open ? "bg-canvas text-primary" : ""}`}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>
      {open ? (
        <div
          data-rail-menu-panel=""
          /* Under the header, across the sidebar: the hide control stands to the right of ⋯. */
          className={`absolute -right-8 top-8 ${Z.popover} w-[232px] rounded-[10px] border border-border bg-card p-1 shadow-2`}
        >
          <HeaderMenuPanel project={project} onClose={close} />
        </div>
      ) : null}
    </div>
  );
}
