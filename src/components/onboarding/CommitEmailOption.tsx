"use client";

import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import type { OperatorSettingsResponse } from "@/app/api/operator/settings/route";
import { useLocale } from "@/lib/i18n";

/**
 * The Project step's one checkbox: keep the owner's private email out of
 * agent commits. Off unless someone ticks it; ticked, agents commit under the
 * owner's GitHub noreply address and Delegatus refuses to publish a commit
 * that carries another one, so the row says which GitHub account that is, or
 * that none is signed in. The setting is the owner's alone: a read the server
 * refuses (a team member) or that fails leaves no row.
 */

type Stored = Pick<OperatorSettingsResponse, "protectCommitEmail" | "commitAccount">;

async function settings(signal: AbortSignal, protect?: boolean): Promise<Stored> {
  const response = await fetch(`/api/operator/settings${protect === undefined ? "?refreshCommitAccount=1" : ""}`, {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    ...(protect === undefined ? {} : {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protectCommitEmail: protect }),
    }),
  });
  if (!response.ok) throw new Error();
  const value = await response.json() as Partial<Stored>;
  const setting = value.protectCommitEmail;
  const account = value.commitAccount;
  if ((setting !== null && typeof setting?.value !== "boolean")
    || (account?.state !== "unresolved" && !(account?.state === "resolved" && typeof account.login === "string"))) throw new Error();
  return { protectCommitEmail: setting, commitAccount: account };
}

export function CommitEmailOption() {
  const { t } = useLocale();
  const id = useId();
  const [stored, setStored] = useState<Stored | null>(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void settings(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setStored(value); },
      () => {},
    ).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, []);

  const on = stored?.protectCommitEmail?.value === true;
  const toggle = async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy || !stored) return;
    const next = !on;
    setBusy(true);
    setFailed(false);
    setStored({ ...stored, protectCommitEmail: { value: next, changedAt: stored.protectCommitEmail?.changedAt ?? "" } });
    try {
      await settings(signal, next);
      /* Ticked, the account behind the noreply address is looked up again so the row names it. */
      const read = await settings(signal);
      if (!signal.aborted) setStored(read);
    } catch {
      if (signal.aborted) return;
      setFailed(true);
      /* A write may have been kept before its answer was lost: the box shows what the server holds. */
      try {
        const read = await settings(signal);
        if (!signal.aborted) setStored(read);
      } catch { if (!signal.aborted) setStored(stored); }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  if (!stored) return null;
  const account = stored.commitAccount;
  return (
    <div data-onboarding-commit-email={on ? "on" : "off"} className="flex flex-col gap-2">
      <button
        type="button"
        role="checkbox"
        aria-checked={on}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        disabled={busy}
        data-onboarding-commit-email-toggle=""
        onClick={() => void toggle()}
        className={`flex w-full items-start gap-3 rounded-[10px] border px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-progress max-sm:py-3 ${on ? "border-accent/50 bg-accent-soft/50" : "border-border bg-card hover:bg-sunken"}`}
      >
        <span aria-hidden className={`mt-[3px] grid h-4 w-4 shrink-0 place-items-center rounded-[4px] border-2 ${on ? "border-accent bg-accent text-white" : "border-strong"}`}>
          {on ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span id={`${id}-label`} className="text-body font-semibold text-primary">{t("onboarding.project.commitEmail")}</span>
          <span id={`${id}-hint`} className="text-ui leading-snug text-secondary">{t("onboarding.project.commitEmailHint")}</span>
        </span>
      </button>
      {on && account.state === "resolved" ? (
        <p role="status" data-onboarding-commit-account="resolved" className="text-ui leading-snug text-secondary">{t("settings.privacy.commitAccountResolved", { login: account.login })}</p>
      ) : on ? (
        <p role="status" data-onboarding-commit-account="unresolved" className="rounded-[8px] bg-warning-soft px-3 py-2 text-ui leading-snug text-warning">{t("settings.privacy.commitAccountUnresolved")}</p>
      ) : null}
      {failed ? <p role="alert" data-onboarding-commit-email-error="" className="rounded-[6px] bg-danger-soft px-2 py-1 text-ui font-semibold leading-snug text-danger">{t("onboarding.project.commitEmailError")}</p> : null}
    </div>
  );
}
