"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { consumePendingAccountPanel, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { useLocale } from "@/lib/i18n";

import { CopilotAccountList, useCopilotAccounts } from "../CopilotAccounts";
import { EngineMark } from "../EngineMark";
import { X } from "../icons";
import { Z } from "../layers";
import type { LimitsSnapshot } from "../limitsSnapshot";
import { formatQuotaAsOf, windowLabel } from "../rateLimit";
import { engineTintOf } from "../utils";
import { LeftValue, WHOLE_LINE } from "./AccountLine";
import { useOutsidePress } from "./useFlyout";

/** A reading older than this names its hour. */
export const OLD_SECONDS = 300;

/** A panel beside the sidebar for an engine whose accounts have no dialog of their own, bounded by the room above its foot. */
export function LinePanel({ title, marker, onClose, children }: { title: string; marker: string; onClose: () => void; children: ReactNode }) {
  const { t } = useLocale();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const fit = () => {
      if (panel.current) setMaxHeight(Math.max(160, Math.floor(panel.current.getBoundingClientRect().bottom - 8)));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  useEffect(() => { close.current?.focus(); }, []);
  /* On the window: a control that goes away while it works leaves the focus on the page. */
  const leave = useRef(onClose);
  useEffect(() => { leave.current = onClose; });
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") leave.current(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div
      ref={panel}
      role="dialog"
      aria-label={title}
      data-engine-panel={marker}
      style={maxHeight === null ? undefined : { maxHeight }}
      className={`absolute bottom-1 left-full ml-2 ${Z.modal} flex w-[min(360px,calc(100vw-264px))] flex-col gap-2 overflow-y-auto overscroll-contain rounded-[14px] border border-border bg-card px-3.5 py-2.5 text-[11.5px] shadow-2 [&>*]:shrink-0`}
    >
      <header className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[12.5px] font-bold">{title}</span>
        <button
          ref={close}
          type="button"
          aria-label={t("accounts.close")}
          onClick={onClose}
          className="rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </header>
      {children}
    </div>
  );
}

/** GitHub Copilot's line: the account new agents start on and what is left of its monthly allowance. A press opens every account. */
export function CopilotLine({ limits: snapshot, host }: { limits: LimitsSnapshot; host: HTMLElement | null }) {
  const { t, locale } = useLocale();
  const { now } = snapshot;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const accounts = useCopilotAccounts({ polling: open, onChanged: snapshot.reload });
  const { body, load } = accounts;
  useOutsidePress(open, "[data-engine-panel=\"copilot\"], [data-engine-limits=\"copilot\"]", () => setOpen(false));
  /* A launch on a signed-out account asks for this panel, where its Sign in is. */
  useEffect(() => {
    const show = () => setOpen(true);
    if (consumePendingAccountPanel("copilot")) show();
    return onAccountPanelRequest((request) => {
      if (request.engine !== "copilot") return;
      show();
      void load();
    });
  }, [load]);
  if (!body || (!body.cli.present && body.accounts.length === 0)) return null;
  const active = body.accounts.find((account) => account.active) ?? null;
  const monthly = active && active.id === snapshot.data?.copilotAccountId ? snapshot.data.copilot?.weekly ?? null : null;
  const left = monthly ? Math.max(0, Math.min(100, 100 - monthly.usedPercent)) : null;
  const old = monthly?.observedAt != null && now - monthly.observedAt > OLD_SECONDS ? formatQuotaAsOf(monthly.observedAt, locale, now * 1000) : null;
  const summary = ["Copilot", active ? active.label : t("copilot.accounts.none"), left === null ? null : `${windowLabel(t, "weekly", monthly?.windowMinutes)} ${t("limits.left")} ${Math.round(left)}%`, old].filter(Boolean).join(" · ");
  return (
    <div data-engine-limits="copilot">
      <button ref={trigger} type="button" data-system-line="" data-snap="" data-counted="" data-account-line-of={active?.id ?? ""} data-account-open={active?.id ?? ""} aria-haspopup="dialog" aria-expanded={open} aria-label={t("copilot.accounts.rowAria")} title={summary} onClick={() => setOpen((value) => !value)} className={WHOLE_LINE}>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span data-meter-name="" className="min-w-0 truncate text-[11.5px] font-semibold text-primary">{active ? active.label : "Copilot"}</span>
          <EngineMark engine="copilot" size={12} label="Copilot" />
        </span>
        {active ? null : <span data-account-note="" className="shrink-0 text-[10px] text-muted">{t("copilot.accounts.none")}</span>}
        {left === null ? null : <LeftValue word={t("limits.left")} left={left} engineColor={engineTintOf("copilot").color} />}
      </button>
      {open && host ? createPortal(
        <LinePanel title={t("copilot.accounts.title")} marker="copilot" onClose={() => {
          setOpen(false);
          requestAnimationFrame(() => trigger.current?.focus());
        }}><CopilotAccountList accounts={accounts} /></LinePanel>,
        host,
      ) : null}
    </div>
  );
}
