"use client";

import { User } from "lucide-react";

import { useLocale } from "@/lib/i18n";

/** How many wait on the operator: the person mark the board's Waiting cards carry, and a number. */
export function NeedsMark({ count, label }: { count: number; label?: string }) {
  const { t } = useLocale();
  if (count <= 0) return null;
  return (
    <span data-rail-needs="" title={t("rail.rowNeedsYou", { count })} {...(label ? { role: "img", "aria-label": label } : {})} className="inline-flex h-[18px] shrink-0 items-center gap-[3px] rounded-full bg-warning-soft px-1 text-[10.5px] font-bold tabular-nums text-warning">
      <User className="h-2.5 w-2.5" strokeWidth={2.6} aria-hidden />
      {count > 99 ? "99+" : count}
    </span>
  );
}
