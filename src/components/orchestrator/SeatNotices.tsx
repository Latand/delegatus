"use client";

import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

const ACTION = "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 pointer-coarse:min-h-11";

/** One line about an open seat conversation, with the read that may change it. */
function Notice({ children, action, onAction, ...attributes }: { children: ReactNode; action?: string; onAction?: () => void } & Record<`data-${string}`, string>) {
  return (
    <div {...attributes} className="flex shrink-0 flex-wrap items-center gap-2 border-y border-border bg-sunken px-3 py-1.5 text-ui text-secondary">
      <p className="min-w-0 flex-1" role="status">{children}</p>
      {action ? (
        <button type="button" onClick={onAction} className={ACTION}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          {action}
        </button>
      ) : null}
    </div>
  );
}

/** The conversation is readable and whether it waits on the operator is not. */
export function AttentionUnavailable({ onRecheck }: { onRecheck: () => void }) {
  const { t } = useLocale();
  return <Notice data-seat-attention="unavailable" action={t("orchPanel.recheck")} onAction={onRecheck}>{t("orchPanel.attentionUnavailable")}</Notice>;
}

/** Stands where the composer would, while the seat's conversation is not open
    for this reader: what is typed there is kept, and nothing can be sent. */
export function SeatNotOpen({ state, denied, onRebind }: { denied: boolean; state: "opening" | "missing" | "unavailable"; onRebind: () => void }) {
  const { t } = useLocale();
  return (
    <Notice data-seat-not-open={state} {...(state === "opening" ? {} : { action: t("orchPanel.rebind"), onAction: onRebind })}>
      {t(denied ? "orchPanel.accessDenied" : state === "opening" ? "orchPanel.resolving" : state === "missing" ? "orchPanel.transcriptNotFound" : "orchPanel.bindStalled")}
    </Notice>
  );
}
