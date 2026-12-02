"use client";

import { openKeys } from "@/components/keys/openKeys";
import type { AsksYouSettingView } from "@/lib/asks/types";
import { useLocale, type TFunction } from "@/lib/i18n";
import { KEY_PROVIDER_NAME } from "@/lib/keys/shared";

import { useAsksYouSetting } from "./asksYouSetting";
import { ProjectSettingRow } from "./ProjectSettingRow";

/** Dollars as the operator reads them; a spend under a cent says so. */
export function usd(amount: number, locale: string): string {
  const format = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return amount > 0 && amount < 0.01 ? `<${format.format(0.01)}` : format.format(amount);
}

/** The row's one muted line: what turning it on sends where, and the month's
    spend. The provider named is the one the next message goes to, whichever
    key or sign-in that is; the plan adds no charge, so it shows no spend. */
export function asksYouHint(t: TFunction, view: AsksYouSettingView | null, locale: string, failed: boolean): string {
  if (failed) return t("asksYou.failed");
  if (!view) return t("openaiServices.what.asks");
  if (!view.keySource) return t("asksYou.noKey");
  /* An answer from a release that named no provider came from OpenRouter, the only one it had. */
  const served = view.provider ?? "openrouter";
  const provider = served === "chatgpt-plan" ? "ChatGPT" : KEY_PROVIDER_NAME[served];
  if (!view.enabled) return t("asksYou.off", { provider });
  if (served === "chatgpt-plan") return t("asksYou.onPlan");
  const values = { spent: usd(view.spentUsd, locale), cap: usd(view.capUsd, locale) };
  /* A signed-in plan takes what the cap no longer covers. */
  return !view.planAvailable && (view.capped > 0 || view.spentUsd >= view.capUsd) ? t("asksYou.capped", values) : t("asksYou.on", { ...values, provider });
}

/*
 * "Asks you" (docs/research/attention-classifier.md §7): whether each agent's
 * turn-ending message goes to the classifier, for the whole installation. Off
 * by default; the hint says what leaves the machine and this month's spend. It
 * sits beside the project's switches in the board's ⋯ menu and the phone's ⋯
 * sheet. With no key and no sign-in at all it cannot be turned on, says what
 * would serve it and opens «Keys».
 */
export function AsksYouRow({ variant, initial, onLeave }: {
  variant: "menu" | "sheet" | "inline";
  /** A known answer, drawn without a read (the evidence drivers pass one). */
  initial?: AsksYouSettingView;
  /** Closes the menu the row stands in, before «Keys» opens. The phone's sheet is replaced by the window itself. */
  onLeave?: () => void;
}) {
  const { t, locale } = useLocale();
  const setting = useAsksYouSetting(initial);
  const view = setting.view;
  const enabled = view?.enabled === true;
  const unserved = view !== null && !view.keySource;
  return (
    <ProjectSettingRow
      label={t("asksYou.label")}
      hint={asksYouHint(t, view, locale, setting.failed)}
      enabled={enabled}
      blocked={unserved}
      disabled={!view || setting.saving || (!enabled && unserved)}
      failed={setting.failed}
      variant={variant}
      rowProps={{ "data-asks-you": view === null ? undefined : enabled ? "on" : "off" }}
      switchProps={{ "data-asks-you-switch": "", onClick: setting.toggle }}
      action={unserved ? (
        <button type="button" data-asks-you-keys="" onClick={() => { onLeave?.(); openKeys(); }}
          className={`self-start font-semibold text-primary underline underline-offset-2 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${variant === "sheet" ? "min-h-11 text-body" : "min-h-6 text-[11px]"}`}>
          {t("keys.open")}
        </button>
      ) : undefined}
    />
  );
}
