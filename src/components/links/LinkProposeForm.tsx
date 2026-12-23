"use client";

import { useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import type { ProposalView } from "@/lib/links/linkProposals";

import { proposalErrorMessage } from "./linkSeverity";

/**
 * One press links two machines: the other one's confirmation opens in a new tab
 * and, once confirmed there, this machine links by itself. No code to carry.
 */
export function LinkProposeForm({ busy, error, detail, ownLabel, ownName, proposals, onPropose, onCancel }: {
  busy: boolean;
  error: string | null;
  /** The machine a refused name clashes with. */
  detail?: string | null;
  /** This machine's name, when the other one refused it. */
  ownLabel?: string | null;
  /** Renames this machine, shown under a refusal of its name. */
  ownName: ReactNode;
  proposals: ProposalView[];
  /** Answers the confirmation address, or null when none was made. */
  onPropose: (input: { url: string; name: string }) => Promise<string | null>;
  onCancel: (id: string) => void;
}) {
  const { t } = useLocale();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const submit = () => {
    if (!url || busy) return;
    /* Opened during the press, so the browser lets it through; it is cut off
       from this page before it goes anywhere. */
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    void onPropose({ url, name }).then((confirm) => {
      if (!tab) return;
      if (confirm) tab.location.replace(confirm); else tab.close();
    });
  };
  /* The newest of each address: an earlier answer for it is history. */
  const latest = [...new Map(proposals.map((proposal) => [proposal.url, proposal])).values()].reverse();
  return <div className="space-y-2">
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <input aria-label={t("links.propose.address")} type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://delegatus.example.com" className="h-11 w-full rounded-[8px] border border-border bg-raised px-3 text-ui text-primary" />
      <input aria-label={t("links.peerName")} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("links.peerName")} className="h-11 w-full rounded-[8px] border border-border bg-raised px-3 text-ui text-primary" />
      <button type="submit" disabled={busy || !url} data-linked-propose="" className="min-h-11 rounded-[8px] bg-accent px-4 text-ui font-semibold text-white disabled:opacity-50">{t("links.propose.link")}</button>
    </form>
    {error ? <p role="alert" data-linked-propose-error={error} className="rounded-[8px] bg-danger-soft px-3 py-2 text-ui text-danger">{proposalErrorMessage(t, error, detail, ownLabel)}</p> : null}
    {error === "own-label-taken" ? ownName : null}
    {latest.map((proposal) => <div key={proposal.id} data-linked-proposal={proposal.status} role="status"
      className={`space-y-2 rounded-[8px] border border-border px-3 py-2 text-ui ${proposal.status === "linked" ? "bg-success-soft text-success" : proposal.status === "waiting" || proposal.status === "connecting" ? "bg-sunken text-primary" : "bg-warning-soft text-warning"}`}>
      <p className="[overflow-wrap:anywhere]">{proposal.status === "waiting" ? t(proposal.error === "peer-not-ready" ? "links.propose.blocked" : "links.propose.waiting", { host: proposal.host })
        : proposal.status === "connecting" ? t("links.propose.connecting", { host: proposal.host })
        : proposal.status === "linked" ? t(proposal.error === "cannot-share" ? "links.propose.linkedNotShared" : "links.propose.linked", { host: proposal.host })
        : proposal.status === "refused" ? t("links.propose.refused", { host: proposal.host })
        : proposal.status === "expired" ? t("links.propose.expired", { host: proposal.host })
        : proposal.status === "cancelled" ? t("links.propose.cancelled", { host: proposal.host })
        : t("links.propose.failed", { host: proposal.host, reason: proposalErrorMessage(t, proposal.error ?? "unavailable", proposal.detail, proposal.ownLabel) })}</p>
      {proposal === latest[0] && !error && proposal.error === "own-label-taken" ? ownName : null}
      {proposal.status === "waiting" ? <>
        <p className="text-muted">{t("links.propose.match")} <code data-linked-match="" className="whitespace-nowrap font-mono text-body font-bold text-primary">{proposal.match}</code></p>
        <div className="flex flex-wrap gap-2">
          <a data-linked-confirm="" href={proposal.confirmUrl} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center rounded-[8px] bg-accent px-4 font-semibold text-white [overflow-wrap:anywhere]">{t("links.propose.open", { host: proposal.host })}</a>
          <button type="button" data-linked-propose-cancel="" disabled={busy} onClick={() => onCancel(proposal.id)} className="min-h-11 rounded-[8px] border border-border px-3 text-primary disabled:opacity-50">{t("common.cancel")}</button>
        </div>
      </> : null}
    </div>)}
  </div>;
}
