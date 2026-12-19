"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { OperatorSettingsResponse } from "@/app/api/operator/settings/route";
import { useLocale } from "@/lib/i18n";

import { BlockRow, RefusalLine, RowButton, SwitchRow } from "./settingsRows";

/*
 * The installation's one Legatus switch (docs/design/legatus/build-plan.md,
 * slice 9): off until the operator turns it on, here in Settings → Roles or in
 * the setup guide's Orchestrator step, which draws this same row. Both write
 * `PUT /api/operator/settings { legatusEnabled }`; the server keeps the switch
 * to the operator and the team owner and records who changed it and when.
 */

type LegatusStatus = Pick<OperatorSettingsResponse, "legatus">;
type Failure = false | "read" | "write" | "owner";

class OwnerOnly extends Error {}

async function legatusStatus(signal: AbortSignal, enabled?: boolean): Promise<LegatusStatus> {
  const response = await fetch("/api/operator/settings", {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    ...(enabled === undefined ? {} : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ legatusEnabled: enabled }) }),
  });
  if (response.status === 403 && enabled !== undefined) throw new OwnerOnly();
  if (!response.ok) throw new Error();
  const value = await response.json() as LegatusStatus;
  if (value.legatus !== null && typeof value.legatus?.enabled !== "boolean") throw new Error();
  return value;
}

type Outcome = { status: LegatusStatus | null; failed: Failure };

/** One read or write of the switch, as what the row shows next. */
async function exchange(signal: AbortSignal, enabled?: boolean): Promise<Outcome> {
  try { return { status: await legatusStatus(signal, enabled), failed: false }; }
  catch (error) {
    // A write may have persisted before its reply was lost: show what is stored.
    const stored = enabled === undefined ? null : await legatusStatus(signal).catch(() => null);
    return { status: stored, failed: enabled === undefined ? "read" : error instanceof OwnerOnly ? "owner" : "write" };
  }
}

const REFUSAL = {
  read: "settings.legatus.unread",
  write: "settings.legatus.failed",
  owner: "settings.legatus.ownerOnly",
} as const;

export function LegatusRow({ surface = "settings" }: { surface?: "settings" | "onboarding" }) {
  const { t } = useLocale();
  const [{ status, failed }, setShown] = useState<Outcome>({ status: null, failed: false });
  const [busy, setBusy] = useState(true);
  const lifetime = useRef<AbortController | null>(null);

  const show = useCallback((signal: AbortSignal, outcome: Outcome) => {
    if (signal.aborted) return;
    setShown(outcome);
    setBusy(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void exchange(controller.signal).then(outcome => show(controller.signal, outcome));
    return () => controller.abort();
  }, [show]);

  const request = (enabled?: boolean) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    if (enabled !== undefined) setShown(shown => ({ ...shown, failed: false }));
    void exchange(signal, enabled).then(outcome => show(signal, outcome));
  };
  const enabled = status === null ? null : status.legatus?.enabled === true;
  return (
    <SwitchRow
      attrs={{ "data-legatus-setting": surface, "data-legatus-enabled": enabled === null ? "" : String(enabled) }}
      label={t("settings.legatus.label")}
      hint={enabled === null ? busy ? t("settings.legatus.reading") : undefined : t(enabled ? "settings.legatus.on" : "settings.legatus.off")}
      enabled={enabled}
      disabled={busy}
      onToggle={() => request(!enabled)}
    >
      {failed && !busy ? <RefusalLine>{t(REFUSAL[failed])}</RefusalLine> : null}
      {!status && failed ? <BlockRow><RowButton type="button" disabled={busy} onClick={() => request()}>{t("settings.privacy.retry")}</RowButton></BlockRow> : null}
    </SwitchRow>
  );
}
