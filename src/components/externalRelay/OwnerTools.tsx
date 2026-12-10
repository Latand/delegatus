"use client";

import { useEffect, useState } from "react";
import { MeterLine } from "@/components/railFooterDensity";
import { useLocale } from "@/lib/i18n";
import type { OwnerToolsProposalView } from "@/lib/externalRelay/ownerToolsSwitch";
import { call, Dot, LINK, PRIMARY, QUIET } from "./relayUi";

/*
 * The owner-tools switch (docs/design/clone-telegram-hands.md D0, §5). Agent
 * first: the pairing row shows the switch read-only, with an agent's open
 * proposal and its link; the owner approves that proposal in the settings
 * dialog. There is no toggle here.
 */
export type OwnerToolsState = { enabled: boolean; pending: { state: "on" | "off"; expiresAt: string; confirmationPath: string } | null };

const clock = (value: string, locale: string) =>
  new Date(value).toLocaleTimeString(locale === "uk" ? "uk-UA" : "en-US", { hour: "2-digit", minute: "2-digit", hour12: false });

export function OwnerToolsLine({ view }: { view: OwnerToolsState }) {
  const { t, locale } = useLocale();
  const pending = view.pending;
  return (
    <>
      <MeterLine label={<span title={t("externalRelay.ownerTools.hint")}>{t("externalRelay.ownerTools")}</span>}
        value={<span data-external-relay-owner-tools={view.enabled ? "on" : "off"}>{t(view.enabled ? "externalRelay.ownerTools.on" : "externalRelay.ownerTools.off")}</span>}
        percent={null} color="" bar={false} />
      {pending ? (
        <p data-external-relay-owner-tools-pending={pending.state} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 py-[3px] text-caption leading-4 text-primary">
          <span className="flex min-w-0 items-start gap-1.5">
            <Dot tone="warn" className="mt-[5px]" />
            <span className="min-w-0 break-words">{t(pending.state === "on" ? "externalRelay.ownerTools.pendingOn" : "externalRelay.ownerTools.pendingOff", { time: clock(pending.expiresAt, locale) })}</span>
          </span>
          <a href={pending.confirmationPath} data-external-relay-owner-tools-review="" className={`${LINK} text-caption max-sm:min-h-11`}>{t("externalRelay.ownerTools.review")}</a>
        </p>
      ) : null}
    </>
  );
}

/** The owner's approval of one proposal, opened from its single-use link. */
export function OwnerToolsProposal({ id, close }: { id: string; close: () => void }) {
  const { t } = useLocale();
  const [proposal, setProposal] = useState<OwnerToolsProposalView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [saved, setSaved] = useState<"on" | "off" | null>(null);
  const endpoint = "/api/external-relay/owner-tools";

  useEffect(() => {
    let active = true;
    void call<OwnerToolsProposalView>(`${endpoint}?proposal=${encodeURIComponent(id)}`, "GET").then(result => {
      if (!active) return;
      if (result.ok) setProposal(result.value); else setError(true);
    });
    return () => { active = false; };
  }, [id]);

  async function accept() {
    if (busy || saved) return;
    setBusy(true);
    const result = await call<{ state: "on" | "off" }>(endpoint, "POST", { confirmed: true, proposalId: id });
    if (result.ok) setSaved(result.value.state); else setError(true);
    setBusy(false);
  }

  const heading = proposal ? t(proposal.state === "on" ? "externalRelay.ownerTools.proposal.on" : "externalRelay.ownerTools.proposal.off") : "";
  return (
    <section className="space-y-2" data-owner-tools-proposal="">
      {proposal && !saved && !error ? (
        <div role="alertdialog" aria-label={heading} data-owner-tools-confirm={proposal.state}
          className="space-y-2 rounded-control border border-warning bg-warning-soft p-2.5 text-ui text-primary">
          <p className="break-words text-caption text-muted">{t(`externalRelay.ownerTools.proposer.${proposal.proposer}`)}</p>
          <p className="break-words font-semibold">{heading}</p>
          <p className="break-words">{t(proposal.state === "on" ? "externalRelay.ownerTools.proposal.leadOn" : "externalRelay.ownerTools.proposal.leadOff")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" autoFocus disabled={busy} className={QUIET} onClick={close}>{t("common.cancel")}</button>
            <button type="button" disabled={busy} className={PRIMARY} data-owner-tools-approve="" onClick={() => void accept()}>{heading}</button>
          </div>
        </div>
      ) : null}
      {saved ? <p role="status">{t(saved === "on" ? "externalRelay.ownerTools.savedOn" : "externalRelay.ownerTools.savedOff")}</p> : null}
      {error ? <p role="alert" className="text-ui text-warning">{t("externalRelay.ownerTools.error")}</p> : null}
    </section>
  );
}
