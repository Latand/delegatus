"use client";

import { TriangleAlert } from "lucide-react";
import { useState } from "react";

import { useLocale, type TFunction } from "@/lib/i18n";
import type { SeatTransitionBlocker } from "@/lib/orchestrator/seatRecords";

import { STUCK_SEAT_INTENT_AFTER_MS } from "./seatState";

function clockLabel(at: string | null, locale: string): string | null {
  const timestamp = Date.parse(at ?? "");
  if (!at || !Number.isFinite(timestamp)) return null;
  return new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(timestamp);
}

/** Closable, and waiting past the panel's settle window. */
function stuckNow(blocker: SeatTransitionBlocker, now = Date.now()): boolean {
  const age = now - Date.parse(blocker.designatedAt);
  return blocker.closable && blocker.seatEpoch !== null && Number.isFinite(age) && age >= STUCK_SEAT_INTENT_AFTER_MS;
}

/**
 * A pending seat intent that holds the project's seat: either a seat change
 * it refused (`refused`) or one the panel shows as stuck (`stuck`). Status and
 * reason come first, then what clears it; the ids stay in the tooltip. When
 * no live launch holds the intent and it has waited past the panel's settle
 * window, the operator may close it, after a confirm step, with a reason.
 */
export function SeatBlockedNotice({ blocker, t, variant = "refused", project, onClosed }: {
  blocker: SeatTransitionBlocker;
  t: TFunction;
  variant?: "refused" | "stuck";
  /** With a project the stuck intent can be closed from here. */
  project?: string;
  onClosed?: () => Promise<void> | void;
}) {
  const { locale } = useLocale();
  const started = clockLabel(blocker.designatedAt, locale) ?? "—";
  const clears = clockLabel(blocker.clearsAt, locale);
  const ids = t("orchPanel.blockedIds", { request: blocker.clientRequestId, launch: blocker.launchId ?? "—" });
  return (
    <div
      className="shrink-0 rounded-surface border border-danger/40 bg-danger-soft px-3 py-2.5"
      role="alert"
      data-orchestrator-intent-error
      data-orchestrator-blocked={blocker.state}
      data-orchestrator-blocked-variant={variant}
    >
      <p className="flex items-center gap-1.5 text-ui font-semibold text-danger">
        <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
        {t(variant === "stuck" ? "orchPanel.stuckTitle" : "orchPanel.blockedTitle")}
      </p>
      <p className="mt-1 text-ui leading-4 text-secondary" title={ids} data-orchestrator-blocked-reason>
        {t(blocker.automatic ? "orchPanel.blockedByAutomatic" : "orchPanel.blockedByRequest", { time: started })}
        {" "}
        {t(`orchPanel.blocked.${blocker.state}` as const)}
      </p>
      <p className="mt-1 text-caption text-muted" data-orchestrator-blocked-clears>
        {clears ? t("orchPanel.blockedClearsAt", { time: clears }) : t("orchPanel.blockedClearsOnSettle")}
      </p>
      {project && stuckNow(blocker) ? <StuckIntentClose project={project} blocker={blocker} t={t} onClosed={onClosed} /> : null}
    </div>
  );
}

function StuckIntentClose({ project, blocker, t, onClosed }: {
  project: string;
  blocker: SeatTransitionBlocker;
  t: TFunction;
  onClosed?: () => Promise<void> | void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = async () => {
    const text = reason.trim();
    if (!text) {
      setError(t("orchPanel.stuckReasonRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/orchestrator/rotate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, closeStuckIntent: { clientRequestId: blocker.clientRequestId, seatEpoch: blocker.seatEpoch, reason: text } }),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; error?: unknown } | null;
      if (!response.ok || body?.ok === false) {
        setError(typeof body?.error === "string" && body.error ? body.error : t("orchPanel.stuckCloseFailed"));
        return;
      }
      setConfirming(false);
      await onClosed?.();
    } catch {
      setError(t("orchPanel.transportLost"));
    } finally {
      setBusy(false);
    }
  };
  if (!confirming) {
    return (
      <button
        type="button"
        className="mt-2 rounded-control border border-danger/45 px-2.5 py-1 text-ui font-semibold text-danger hover:bg-danger/10"
        data-orchestrator-close-stuck
        onClick={() => { setReason(t("orchPanel.stuckReasonDefault")); setError(null); setConfirming(true); }}
      >
        {t("orchPanel.stuckClose")}
      </button>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-1.5" data-orchestrator-close-stuck-confirm>
      <p className="text-ui leading-4 text-secondary">{t("orchPanel.stuckConfirm")}</p>
      <label className="flex flex-col gap-1 text-caption text-muted">
        {t("orchPanel.stuckReasonLabel")}
        <textarea
          className="min-h-12 rounded-control border border-border bg-canvas px-2 py-1 text-ui text-primary"
          maxLength={400}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          data-orchestrator-close-stuck-reason
        />
      </label>
      {error ? <p className="text-caption text-danger" role="alert" data-orchestrator-close-stuck-error>{error}</p> : null}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          className="rounded-control bg-danger px-2.5 py-1 text-ui font-semibold text-white disabled:opacity-60"
          data-orchestrator-close-stuck-submit
          onClick={() => void close()}
        >
          {t("orchPanel.stuckCloseConfirm")}
        </button>
        <button
          type="button"
          disabled={busy}
          className="rounded-control border border-border px-2.5 py-1 text-ui text-secondary"
          data-orchestrator-close-stuck-cancel
          onClick={() => setConfirming(false)}
        >
          {t("orchPanel.stuckCloseCancel")}
        </button>
      </div>
    </div>
  );
}
