"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { OperatorSettingsResponse } from "@/app/api/operator/settings/route";
import { useLocale } from "@/lib/i18n";

import { BlockRow, BUTTON, RefusalLine, SwitchRow } from "./settingsRows";

type CleanerStatus = Pick<OperatorSettingsResponse, "diskCleaner" | "diskCleanerMode" | "diskCleanerEnvironment">;

async function cleanerStatus(signal: AbortSignal, enabled?: boolean): Promise<CleanerStatus> {
  const response = await fetch("/api/operator/settings", {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    ...(enabled === undefined ? {} : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ diskCleaner: enabled }) }),
  });
  if (!response.ok) throw new Error();
  const value = await response.json() as CleanerStatus;
  if (value.diskCleaner !== null && typeof value.diskCleaner?.value !== "boolean") throw new Error();
  return value;
}

type Outcome = { status: CleanerStatus | null; failed: false | "read" | "write" };

/** One read or write of the setting, as what the row shows next. */
async function exchange(signal: AbortSignal, enabled?: boolean): Promise<Outcome> {
  try { return { status: await cleanerStatus(signal, enabled), failed: false }; }
  catch {
    // A write may have persisted before its reply was lost: show what is stored.
    const stored = enabled === undefined ? null : await cleanerStatus(signal).catch(() => null);
    return { status: stored, failed: enabled === undefined ? "read" : "write" };
  }
}

/** The automatic disk cleaner's switch. It applies to the running Viewer; a
    service environment that turns the cleaner off wins and locks the switch.
    The hint says what the cleaner does now, and names what forces it. */
export function DiskCleanerRow() {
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
    setShown(shown => ({ ...shown, failed: false }));
    void exchange(signal, enabled).then(outcome => show(signal, outcome));
  };
  const override = status?.diskCleanerEnvironment ?? null;
  const locked = override?.mode === "off";
  const enabled = !locked && status?.diskCleaner?.value !== false;
  const hint = locked ? t("settings.general.cleanerForced", { variable: override.variable })
    : override?.mode === "dry-run" ? t("settings.general.cleanerDryRun", { variable: override.variable })
      : t("settings.general.cleanerHint");
  return (
    <SwitchRow
      attrs={{ "data-disk-cleaner-setting": "", "data-disk-cleaner-mode": status?.diskCleanerMode ?? "" }}
      label={t("settings.general.cleaner")}
      hint={hint}
      enabled={status !== null && enabled}
      disabled={busy || status === null || locked}
      onToggle={() => request(!enabled)}
    >
      {failed ? <RefusalLine>{t(failed === "read" ? "settings.general.cleanerUnread" : "settings.general.cleanerFailed")}</RefusalLine> : null}
      {!status && failed ? <BlockRow><button type="button" className={BUTTON} disabled={busy} onClick={() => request()}>{t("settings.privacy.retry")}</button></BlockRow> : null}
    </SwitchRow>
  );
}
