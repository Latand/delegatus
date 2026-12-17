"use client";

import { useState } from "react";
import type { AccountOption, AccountReserveView, EngineAccountsState } from "@/hooks/useEngineAccounts";
import { useLocale } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { formatResetClock } from "./rateLimit";

type ReserveDaytime = { start: number; end: number };
type ReserveSetting = { shape: "ceiling" | "pace"; percent: number; daytime: ReserveDaytime | null } | null;

/** The reserve presets the row offers; a stored value outside them is added. */
const RESERVE_CHOICES = ["ceiling:95", "ceiling:90", "ceiling:85", "ceiling:80", "pace:5", "pace:10", "pace:15", "pace:20"] as const;
/** Daytime windows the row offers, the default 08–23 first. */
const DAYTIME_CHOICES = ["8-23", "9-21", "7-22"] as const;

const pad = (hour: number) => String(hour).padStart(2, "0");
const reserveValue = (reserve: AccountReserveView | undefined) => reserve ? `${reserve.shape}:${reserve.percent}` : "none";
const daytimeValue = (daytime: ReserveDaytime | null | undefined) => daytime ? `${daytime.start}-${daytime.end}` : "always";
const parseDaytime = (value: string): ReserveDaytime | null => {
  const match = /^(\d+)-(\d+)$/.exec(value);
  return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
};

/** The operator's one write: PATCH the reserve route, then re-read the panel. */
export async function saveAccountReserve(engine: "claude" | "codex", accountId: string, reserve: ReserveSetting): Promise<boolean> {
  try {
    const response = await fetch("/api/accounts/reserve", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine, accountId, reserve }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** The short reserve note the row's status dot carries in its popover; null unless the reserve holds new work now. */
export function reserveDotNote(reserve: AccountReserveView | undefined, now: number, t: ReturnType<typeof useLocale>["t"]): string | null {
  if (!reserve?.blocks) return null;
  return reserve.until === null ? t("accounts.reserve.holding") : t("accounts.reserve.holdingUntil", { time: formatResetClock(reserve.until, now) });
}

/**
 * The reserve line under an account's limits: the setting, the pace and
 * today's spend, led by a small dot that is amber while the reserve holds new
 * work back. Plain text in the row's own type, no pill.
 */
export function AccountReserveLine({ account, now, className }: { account: AccountOption; now: number; className: string }) {
  const { t } = useLocale();
  const reserve = account.reserve;
  if (!reserve) return null;
  const parts = [reserve.shape === "ceiling"
    ? t("accounts.reserve.ceilingLine", { percent: reserve.percent })
    : t("accounts.reserve.paceLine", { percent: reserve.percent })];
  if (reserve.daytime) parts.push(t("accounts.reserve.nightsOnly", { start: pad(reserve.daytime.start), end: pad(reserve.daytime.end) }));
  if (reserve.shape === "pace" && reserve.pacePerDay !== null) {
    parts.push(t("accounts.reserve.pace", { pace: reserve.pacePerDay }));
    if (reserve.todaySpend !== null) parts.push(t("accounts.reserve.today", { spend: reserve.todaySpend }));
  }
  const note = reserveDotNote(reserve, now, t) ?? (reserve.active ? null : t("accounts.reserve.openByDay"));
  if (note) parts.push(note);
  return (
    <p data-account-reserve={account.id} data-account-reserve-blocks={reserve.blocks ? "true" : undefined} data-account-line className={`flex items-baseline gap-1.5 break-words ${className}`}>
      <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-full ${reserve.blocks ? "bg-warning" : "bg-muted/60"}`} />
      <span className={reserve.blocks ? "text-warning" : "text-muted"}>{parts.join(" · ")}</span>
    </p>
  );
}

/**
 * The open row's reserve controls: the reserve itself and the hours it is
 * lifted, both on the panel's existing select, and the line that says running
 * turns are never interrupted. Only the operator's session can save them; the
 * route refuses agents.
 */
export function AccountReserveControls({ account, engine, state, phone, className }: {
  account: AccountOption;
  engine: "claude" | "codex";
  state: Pick<EngineAccountsState, "refresh">;
  phone: boolean;
  className: string;
}) {
  const { t } = useLocale();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<{ reserve: string; daytime: string; from: string } | null>(null);
  const stored = `${reserveValue(account.reserve)}|${daytimeValue(account.reserve?.daytime)}`;
  const live = pending && pending.from === stored ? pending : null;
  const shownReserve = live?.reserve ?? reserveValue(account.reserve);
  const shownDaytime = live?.daytime ?? daytimeValue(account.reserve?.daytime);
  const save = async (reserve: string, daytime: string) => {
    setFailed(false);
    setSaving(true);
    setPending({ reserve, daytime, from: stored });
    const [shape, percent] = reserve.split(":");
    const ok = await saveAccountReserve(engine, account.id, reserve === "none" ? null
      : { shape: shape as "ceiling" | "pace", percent: Number(percent), daytime: daytime === "always" ? null : parseDaytime(daytime) });
    setSaving(false);
    if (!ok) { setFailed(true); setPending(null); return; }
    await state.refresh();
  };
  const reserveChoices: string[] = (RESERVE_CHOICES as readonly string[]).includes(shownReserve) || shownReserve === "none"
    ? [...RESERVE_CHOICES] : [...RESERVE_CHOICES, shownReserve];
  const daytimeChoices: string[] = (DAYTIME_CHOICES as readonly string[]).includes(shownDaytime) || shownDaytime === "always"
    ? [...DAYTIME_CHOICES] : [...DAYTIME_CHOICES, shownDaytime];
  const control = phone ? "min-h-11" : "";
  const label = (value: string) => {
    const [shape, percent] = value.split(":");
    return shape === "ceiling" ? t("accounts.reserve.optionCeiling", { percent }) : t("accounts.reserve.optionPace", { percent });
  };
  return (
    <div data-account-reserve-controls={account.id} className="flex flex-col gap-1">
      <label className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${className}`}>
        <span className="text-muted">{t("accounts.reserve.label")}</span>
        <Select
          data-account-reserve-select={account.id}
          aria-label={t("accounts.reserve.aria", { label: account.label })}
          value={shownReserve}
          disabled={saving}
          className={control}
          onChange={(event) => void save(event.target.value, shownDaytime)}
        >
          <option value="none">{t("accounts.reserve.none")}</option>
          {reserveChoices.map((value) => <option key={value} value={value}>{label(value)}</option>)}
        </Select>
      </label>
      {shownReserve !== "none" ? (
        <label className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${className}`}>
          <span className="text-muted">{t("accounts.reserve.when")}</span>
          <Select
            data-account-reserve-daytime={account.id}
            aria-label={t("accounts.reserve.whenAria", { label: account.label })}
            value={shownDaytime}
            disabled={saving}
            className={control}
            onChange={(event) => void save(shownReserve, event.target.value)}
          >
            <option value="always">{t("accounts.reserve.always")}</option>
            {daytimeChoices.map((value) => {
              const window = parseDaytime(value)!;
              return <option key={value} value={value}>{t("accounts.reserve.outside", { start: pad(window.start), end: pad(window.end) })}</option>;
            })}
          </Select>
        </label>
      ) : null}
      <p data-account-reserve-scope className={`break-words text-muted ${className}`}>{t("accounts.reserve.scope")}</p>
      {failed ? <p role="alert" data-account-reserve-failed className={`break-words text-danger ${className}`}>{t("accounts.reserve.saveFailed")}</p> : null}
    </div>
  );
}
