"use client";

import { AlertTriangle } from "lucide-react";
import { useEffect, useId, useRef } from "react";

import { useLocale, type TFunction } from "@/lib/i18n";

/**
 * The step before any role runs on Antigravity (Gemini): it names the rows and
 * the engine, and nothing is written until the person presses the move. A role
 * never lands here from a rule, a banner or an Undo without it; the server
 * refuses the write too (`PUT /api/roles` answers 428 without `confirmAntigravity`).
 * Keep as is takes the focus, so Enter alone never confirms.
 */

/** Row names as one phrase: "Builder", "Builder and Reviewer", "Builder, Reviewer and Verifier". */
export function rowNames(labels: readonly string[], t: TFunction): string {
  if (labels.length < 2) return labels[0] ?? "";
  return t("onboarding.agents.listAnd", { first: labels.slice(0, -1).join(", "), last: labels.at(-1)! });
}

/** The words for a refused `PUT /api/roles`, in the operator's language: the
    server's own text is English only, so its two refusals of this change are
    told here by their code. */
export function roleWriteRefusal(body: { error?: string; code?: string } | null, status: number, t: TFunction): string {
  if (body?.code === "antigravity_unconfirmed") return t("onboarding.agents.agyRefused");
  if (body?.code === "role_presets_audit_unavailable") return t("onboarding.agents.auditRefused");
  return body?.error || `HTTP ${status}`;
}

export function AntigravityConfirm({ labels, project = false, onConfirm, onCancel }: { labels: readonly string[]; /** The move is one project's own row. */ project?: boolean; onConfirm: () => void; onCancel: () => void }) {
  const { t } = useLocale();
  const titleId = useId();
  const bodyId = useId();
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus(); }, []);
  return (
    <div role="alertdialog" aria-labelledby={titleId} aria-describedby={bodyId} data-mapping-agy-confirm="" data-settings-unit="" className="flex flex-col gap-2 rounded-[12px] bg-warning-soft p-3">
      <p className="flex items-start gap-1.5 text-body text-primary">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
        <span className="flex flex-col gap-1">
          <span id={titleId} className="font-semibold">{t("onboarding.agents.agyConfirmTitle")}</span>
          <span id={bodyId} data-mapping-agy-rows="">{t(project ? "onboarding.agents.agyConfirmBodyProject" : "onboarding.agents.agyConfirmBody", { rows: rowNames(labels, t) })}</span>
        </span>
      </p>
      <div className="flex flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
        <button type="button" data-mapping-agy-yes="" onClick={onConfirm} className="inline-flex h-8 items-center justify-center rounded-[8px] bg-brand px-3 text-ui font-semibold text-on-brand hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11">
          {t("onboarding.agents.agyConfirmYes")}
        </button>
        <button ref={keep} type="button" data-mapping-agy-no="" onClick={onCancel} className="inline-flex h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3 text-ui font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11">
          {t("onboarding.agents.agyConfirmNo")}
        </button>
      </div>
    </div>
  );
}
