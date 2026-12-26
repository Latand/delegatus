"use client";

import { useRef, type ReactNode } from "react";

import { useWholeLines } from "./useWholeLines";

/** The lines over the field about messages that were not delivered. */
export function UndeliveredNotices({ label, children }: { label: string; children: ReactNode }) {
  const list = useRef<HTMLElement>(null);
  useWholeLines(list);
  return <section ref={list} data-testid="composer-payload-recovery" className="fld-undelivered" aria-label={label}>{children}</section>;
}
