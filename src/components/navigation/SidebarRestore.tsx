"use client";

import { PanelLeft } from "lucide-react";
import { createContext, useContext } from "react";

import { useLocale } from "@/lib/i18n";

/** How a page's bar brings the hidden sidebar back; null while the sidebar is on screen and on the phone, which has none. */
export const SidebarRestoreContext = createContext<(() => void) | null>(null);

/**
 * All that is left of a hidden sidebar: one small control at the head of the
 * page's own bar. Every desktop page draws it first in its bar, and it is
 * nothing at all while the sidebar stands beside the page.
 */
export function SidebarRestore() {
  const { t } = useLocale();
  const show = useContext(SidebarRestoreContext);
  if (!show) return null;
  return (
    <button
      type="button"
      data-rail-restore=""
      title={t("nav.restore")}
      aria-label={t("nav.restore")}
      onClick={() => {
        show();
        requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-rail-hide]")?.focus());
      }}
      className="-ml-1.5 grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    >
      <PanelLeft className="h-4 w-4" aria-hidden />
    </button>
  );
}
