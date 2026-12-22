"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { consumePendingAccountPanel, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { useLocale } from "@/lib/i18n";

import { CopilotAccountList, useCopilotAccounts } from "../CopilotAccounts";
import { X } from "../icons";
import { Z } from "../layers";
import type { LimitsSnapshot } from "../limitsSnapshot";
import { formatQuotaAsOf } from "../rateLimit";
import { engineTintOf } from "../utils";
import { AccountLine, limitWords } from "./AccountLine";
import { useOutsidePress } from "./useFlyout";

/** A reading older than this names its hour. */
const OLD_SECONDS = 300;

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

/** GitHub Copilot's accounts. Its allowance is a monthly one and is known for the account new agents start on. */
export function CopilotLines({ limits: snapshot, host }: { limits: LimitsSnapshot; host: HTMLElement | null }) {
  const { t, locale } = useLocale();
  const { now } = snapshot;
  const [open, setOpen] = useState<string | null>(null);
  const lines = useRef<HTMLDivElement>(null);
  const accounts = useCopilotAccounts({ polling: open !== null, onChanged: snapshot.reload });
  const { body, load } = accounts;
  useOutsidePress(open !== null, "[data-engine-panel=\"copilot\"], [data-engine-limits=\"copilot\"]", () => setOpen(null));
  /* A launch on a signed-out account asks for this panel, where its Sign in is. */
  useEffect(() => {
    const show = (account: string) => setOpen(account);
    const pending = consumePendingAccountPanel("copilot");
    if (pending) show(pending.accountId);
    return onAccountPanelRequest((request) => {
      if (request.engine !== "copilot") return;
      show(request.accountId);
      void load();
    });
  }, [load]);
  if (!body || (!body.cli.present && body.accounts.length === 0)) return null;
  const monthly = snapshot.data?.copilot?.weekly ?? null;
  const rows = body.accounts.length ? body.accounts : [null];
  const close = () => {
    const account = open;
    setOpen(null);
    requestAnimationFrame(() => {
      const triggers = [...lines.current?.querySelectorAll<HTMLElement>("[data-account-open]") ?? []];
      (triggers.find((trigger) => trigger.dataset.accountOpen === account) ?? triggers[0])?.focus();
    });
  };
  return (
    <div ref={lines} data-engine-limits="copilot">
      {rows.map((account) => {
        const window = account && account.active && account.id === snapshot.data?.copilotAccountId ? monthly : null;
        const old = window?.observedAt != null && now - window.observedAt > OLD_SECONDS ? formatQuotaAsOf(window.observedAt, locale, now * 1000) : null;
        const note = !account ? t("copilot.accounts.none")
          : account.auth === "signed_out" ? t("copilot.accounts.signedOut")
            : t("limits.noDataYet");
        const id = account?.id ?? "";
        return (
          <AccountLine
            key={id}
            account={id}
            name={account?.label ?? "Copilot"}
            mark={<span role="img" aria-label="Copilot" className="grid h-3 w-3 place-items-center"><span className="h-2 w-2 rounded-full" style={{ backgroundColor: engineTintOf("copilot").color }} /></span>}
            words={window ? limitWords(t, null, window, now, old) : note.charAt(0).toLocaleUpperCase() + note.slice(1)}
            left={window ? Math.max(0, Math.min(100, Math.round(100 - window.usedPercent))) : null}
            note={note}
            stale={Boolean(old)}
            current={Boolean(account?.active && body.accounts.length > 1)}
            open={open === id}
            openLabel={t("nav.openAccounts", { engine: "Copilot", account: account?.label ?? t("copilot.accounts.none") })}
            onOpen={() => setOpen((current) => (current === id ? null : id))}
          />
        );
      })}
      {open !== null && host ? createPortal(
        <LinePanel title={t("copilot.accounts.title")} marker="copilot" onClose={close}><CopilotAccountList accounts={accounts} /></LinePanel>,
        host,
      ) : null}
    </div>
  );
}
