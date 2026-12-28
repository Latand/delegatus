"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { type AccountOption, useEngineAccounts } from "@/hooks/useEngineAccounts";
import { consumePendingAccountPanel, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { claudeTierDisplayName } from "@/lib/agent/models";
import { type TFunction, useLocale } from "@/lib/i18n";
import { LIMITS_FRESHNESS_S, quotaAsEngineLimits, quotaReadingFromAccountLimits, quotaReadingFromEngineLimits, reconcileQuotaReadings, type ReconciledQuota, weeklyQuota } from "@/lib/rateLimit";
import type { EngineLimits, LimitsProvenance } from "@/lib/types";

import { AccountsPanel } from "../onDemand/dialogs";
import { BurndownPanel } from "../BurndownPanel";
import { EngineMark } from "../EngineMark";
import { fmtLimitsFailureReason, fmtQuotaStaleHint, limitsForActiveAccount, type LimitsSnapshot } from "../limitsSnapshot";
import { formatQuotaAsOf, windowLabel } from "../rateLimit";
import { engineTintOf, fmtAge } from "../utils";
import { AccountLine } from "./AccountLine";
import { useOutsidePress } from "./useFlyout";

const NOT_READ: LimitsProvenance = { source: "unavailable", reason: null, staleSince: null };

/** Every window of a reading as the line's tooltip names it: "5h left 60% · Week left 90%". */
function windowsSummary(t: TFunction, quota: ReconciledQuota, limits: EngineLimits | null): string {
  if (!limits) return "";
  const left = (name: string, usedPercent: number) => `${name} ${t("limits.left")} ${Math.round(100 - usedPercent)}%`;
  return [
    limits.session ? left(windowLabel(t, "session", limits.session.windowMinutes), limits.session.usedPercent) : null,
    limits.weekly ? left(windowLabel(t, "weekly", limits.weekly.windowMinutes), limits.weekly.usedPercent) : null,
    ...quota.tiers.map(({ value }) => left(t("limits.tierWeek", { tier: claudeTierDisplayName(value.tier, value.label) }), value.usedPercent)),
  ].filter(Boolean).join(" · ");
}

/** The window beside the sidebar: the engine's accounts on one of them, or that account's chart, opened from its line or from the accounts. */
interface Beside {
  account: string;
  chart: "line" | "accounts" | null;
}

/**
 * Claude's or Codex's accounts, a line each, in the order the account list
 * holds them. A line's name opens the engine's accounts panel on its account,
 * where accounts are switched, added and removed; its value opens the
 * account's burndown chart, which the panel opens too, in its own place.
 */
export function EngineAccountLines({ engine, label, limits: snapshot, host }: {
  engine: "claude" | "codex";
  label: string;
  limits: LimitsSnapshot;
  /** Where the panels are drawn: the system block, outside its scrolled list. */
  host: HTMLElement | null;
}) {
  const { locale, t } = useLocale();
  const accounts = useEngineAccounts(engine);
  const { now, reload } = snapshot;
  const [open, setOpen] = useState<Beside | null>(null);
  const lines = useRef<HTMLDivElement>(null);
  const inside = `[data-engine-panel="${engine}"], [data-engine-limits="${engine}"], [data-burndown-dialog]`;
  useOutsidePress(open !== null, inside, () => setOpen(null));

  const focusLine = (account: string, part: "open" | "chart") => requestAnimationFrame(() => {
    const line = [...lines.current?.querySelectorAll<HTMLElement>("[data-account-line-of]") ?? []].find((row) => row.dataset.accountLineOf === account) ?? lines.current;
    (line?.querySelector<HTMLElement>(part === "chart" ? "[data-account-chart-open]" : "[data-account-open]") ?? line?.querySelector<HTMLElement>("[data-account-open]"))?.focus();
  });

  /* A press on an account's badge elsewhere asks for this panel on that account. */
  useEffect(() => {
    const show = (account: string) => setOpen({ account, chart: null });
    const pending = consumePendingAccountPanel(engine);
    if (pending) show(pending.accountId);
    return onAccountPanelRequest((request) => { if (request.engine === engine) show(request.accountId); });
  }, [engine]);

  /* A switch of account, or a fresher reading an account's row fetched, makes the polled payload old. */
  const versions = `${accounts.identityVersion}:${accounts.limitsVersion}`;
  const seen = useRef(versions);
  useEffect(() => {
    if (seen.current === versions) return;
    seen.current = versions;
    reload();
  }, [versions, reload]);

  const tint = engineTintOf(engine);
  const payload = snapshot.data?.[engine] ?? null;
  const payloadAccount = (engine === "claude" ? snapshot.data?.claudeAccountId : snapshot.data?.codexAccountId) ?? null;
  const provenance = snapshot.data?.provenance[engine] ?? NOT_READ;

  const read = (account: AccountOption | undefined, active: boolean): { quota: ReconciledQuota; limits: EngineLimits | null } => {
    const quota = reconcileQuotaReadings(
      active ? quotaReadingFromEngineLimits(limitsForActiveAccount(payload, payloadAccount, accounts.active), provenance, snapshot.at) : null,
      quotaReadingFromAccountLimits(account?.limits),
      now,
    );
    return { quota, limits: quotaAsEngineLimits(quota) };
  };
  const loading = accounts.status === "loading" || Boolean(payload && payloadAccount !== accounts.active);
  const failure = loading ? null : fmtLimitsFailureReason(provenance, locale);
  const rows: { id: string; name: string; account?: AccountOption }[] = accounts.accounts.length
    ? accounts.accounts.map((account) => ({ id: account.id, name: account.label, account }))
    : [{ id: accounts.active, name: t("accounts.trigger") }];
  const activeQuota = read(accounts.accounts.find((account) => account.id === accounts.active), true).quota;
  const shown = open ? accounts.accounts.find((account) => account.id === open.account) : undefined;
  const chart = open?.chart && shown ? read(shown, shown.id === accounts.active).limits : null;

  return (
    <div ref={lines} data-engine-limits={engine}>
      {rows.map(({ id, name, account }) => {
        const active = id === accounts.active;
        const { quota, limits } = read(account, active);
        const weekly = weeklyQuota(quota);
        const windows = windowsSummary(t, quota, limits);
        const waiting = active && loading;
        const old = [quota.weekly, quota.session, ...quota.tiers].find((window) => window?.stale) ?? null;
        const age = old && limits?.capturedAt && now - limits.capturedAt > LIMITS_FRESHNESS_S ? fmtAge(limits.capturedAt) : null;
        const failed = active ? failure : null;
        const asOf = old ? fmtQuotaStaleHint(true, old.observedAt, locale)
          : failed ? formatQuotaAsOf(limits?.capturedAt, locale) : null;
        const staleReason = [asOf, age ? t("limits.stale", { stale: age }) : null, failed].filter(Boolean).join(" · ") || null;
        const missing = failed ?? (waiting ? "…" : t("limits.noDataYet"));
        return (
          <AccountLine
            key={id}
            account={id}
            name={name}
            mark={<EngineMark engine={engine} size={12} label={label} />}
            engineColor={tint.color}
            active={active}
            several={rows.length > 1}
            left={weekly?.percent ?? null}
            reason={windows ? t("limits.noWeekly") : missing}
            summary={[label, name, account?.plan ?? limits?.plan, windows || (failed ? null : waiting ? t("limits.accountLoading") : t("limits.noDataYet")), staleReason].filter(Boolean).join(" · ")}
            staleReason={staleReason}
            faint={Boolean(old)}
            busy={active && accounts.migration?.state === "draining"}
            openLabel={t("accounts.triggerAria", { engine: `${label} · ${name}` })}
            open={open?.account === id && !open.chart}
            onOpen={() => setOpen((current) => (current?.account === id && !current.chart ? null : { account: id, chart: null }))}
            chartLabel={t("burndown.openAria", { engine: `${label} · ${name}` })}
            chartOpen={open?.account === id && open.chart !== null}
            onChart={account && (windows || !waiting) ? () => setOpen((current) => (current?.account === id && current.chart ? null : { account: id, chart: "line" })) : undefined}
          />
        );
      })}
      {open && host ? createPortal(
        <div data-engine-panel={engine}>
          {open.chart && shown ? (
            <BurndownPanel
              key={shown.id}
              engine={engine}
              label={label}
              plan={chart?.plan ?? null}
              accountId={shown.id}
              accountLabel={shown.label}
              reading={chart}
              onClose={() => {
                /* Back where it was opened from: the accounts, or the line itself. */
                setOpen(open.chart === "accounts" ? { account: shown.id, chart: null } : null);
                if (open.chart === "line") focusLine(shown.id, "chart");
              }}
            />
          ) : (
            <AccountsPanel
              key={open.account}
              state={accounts}
              focusAccountId={open.account || null}
              quotaOverride={{ accountId: accounts.active, quota: activeQuota, now }}
              onChart={(account) => setOpen({ account, chart: "accounts" })}
              onClose={() => { const account = open.account; setOpen(null); focusLine(account, "open"); }}
            />
          )}
        </div>,
        host,
      ) : null}
    </div>
  );
}
