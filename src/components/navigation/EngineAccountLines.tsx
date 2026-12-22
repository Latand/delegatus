"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { type AccountOption, useEngineAccounts } from "@/hooks/useEngineAccounts";
import { consumePendingAccountPanel, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { useLocale } from "@/lib/i18n";
import { quotaAsEngineLimits, quotaReadingFromAccountLimits, quotaReadingFromEngineLimits, reconcileQuotaReadings, type ReconciledQuota, weeklyQuota } from "@/lib/rateLimit";
import type { EngineLimits, LimitsProvenance } from "@/lib/types";

import { AccountsPanel } from "../AccountsPanel";
import { BurndownPanel } from "../BurndownPanel";
import { EngineMark } from "../EngineMark";
import { fmtLimitsFailureReason, fmtQuotaStaleHint, limitsForActiveAccount, type LimitsSnapshot } from "../limitsSnapshot";
import { AccountLine, limitWords } from "./AccountLine";
import { useOutsidePress } from "./useFlyout";

const NOT_READ: LimitsProvenance = { source: "unavailable", reason: null, staleSince: null };

/**
 * Claude's or Codex's accounts, a line each. A line opens the engine's
 * accounts panel on its account, where accounts are switched, added and
 * removed; the panel opens an account's burndown chart in its own place.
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
  const [open, setOpen] = useState<{ account: string; chart: boolean } | null>(null);
  const lines = useRef<HTMLDivElement>(null);
  const inside = `[data-engine-panel="${engine}"], [data-engine-limits="${engine}"], [data-burndown-dialog]`;
  useOutsidePress(open !== null, inside, () => setOpen(null));

  const focusLine = (account: string) => requestAnimationFrame(() => {
    const triggers = [...lines.current?.querySelectorAll<HTMLElement>("[data-account-open]") ?? []];
    (triggers.find((trigger) => trigger.dataset.accountOpen === account) ?? triggers[0])?.focus();
  });

  /* A press on an account's badge elsewhere asks for this panel on that account. */
  useEffect(() => {
    const show = (account: string) => setOpen({ account, chart: false });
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
    : [{ id: accounts.active, name: label }];
  const activeQuota = read(accounts.accounts.find((account) => account.id === accounts.active), true).quota;
  const shown = open ? accounts.accounts.find((account) => account.id === open.account) : undefined;
  const chart = open?.chart && shown ? read(shown, shown.id === accounts.active).limits : null;

  return (
    <div ref={lines} data-engine-limits={engine}>
      {rows.map(({ id, name, account }) => {
        const active = id === accounts.active;
        const { quota } = read(account, active);
        const weekly = weeklyQuota(quota);
        /* A plan that reports its week as the only window has no shorter one to name. */
        const session = quota.session && quota.session.value !== weekly?.value ? quota.session.value : null;
        const old = [quota.weekly, quota.session, ...quota.tiers].find((window) => window?.stale) ?? null;
        const because = [fmtQuotaStaleHint(Boolean(old), old?.observedAt ?? null, locale), active ? failure : null].filter(Boolean).join(", ") || null;
        return (
          <AccountLine
            key={id}
            account={id}
            name={name}
            mark={<EngineMark engine={engine} size={12} label={label} />}
            words={limitWords(t, session, weekly?.value ?? null, now, because)}
            left={weekly ? Math.round(weekly.percent) : null}
            note={active && loading && !quota.session ? "…" : t("nav.noData")}
            stale={Boolean(old)}
            busy={active && accounts.migration?.state === "draining"}
            current={active && rows.length > 1}
            open={open?.account === id}
            openLabel={t("nav.openAccounts", { engine: label, account: name })}
            onOpen={() => setOpen((current) => (current?.account === id && !current.chart ? null : { account: id, chart: false }))}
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
              onClose={() => setOpen({ account: shown.id, chart: false })}
            />
          ) : (
            <AccountsPanel
              key={open.account}
              state={accounts}
              focusAccountId={open.account || null}
              quotaOverride={{ accountId: accounts.active, quota: activeQuota, now }}
              onChart={(account) => setOpen({ account, chart: true })}
              onClose={() => { const account = open.account; setOpen(null); focusLine(account); }}
            />
          )}
        </div>,
        host,
      ) : null}
    </div>
  );
}
