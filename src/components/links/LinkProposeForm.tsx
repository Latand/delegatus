"use client";

import { useEffect, useRef, useState } from "react";

import { useLocale } from "@/lib/i18n";
import type { ProposalView } from "@/lib/links/linkProposals";

import type { LinkHint } from "./openLinkedSettings";
import { proposalErrorMessage } from "./linkSeverity";

export function LinkProposeForm({ busy, error, proposals, onPropose, onCancel }: {
  busy: boolean;
  error: string | null;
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
    void onPropose({ url, name }).then(confirm => {
      if (confirm) window.location.assign(confirm);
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
    {error ? <p role="alert" data-linked-propose-error={error} className="rounded-[8px] bg-danger-soft px-3 py-2 text-ui text-danger">{proposalErrorMessage(t, error)}</p> : null}
    {latest.map((proposal) => <div key={proposal.id} data-linked-proposal={proposal.status} role="status"
      className={`space-y-2 rounded-[8px] border border-border px-3 py-2 text-ui ${proposal.status === "linked" ? "bg-success-soft text-success" : proposal.status === "waiting" || proposal.status === "connecting" ? "bg-sunken text-primary" : "bg-warning-soft text-warning"}`}>
      <p className="[overflow-wrap:anywhere]">{proposal.status === "waiting" ? t(proposal.error === "peer-not-ready" ? "links.propose.blocked" : "links.propose.waiting", { host: proposal.host })
        : proposal.status === "connecting" ? t("links.propose.connecting", { host: proposal.host })
        : proposal.status === "linked" ? t(proposal.error === "cannot-share" ? "links.propose.linkedNotShared" : "links.propose.linked", { host: proposal.host })
        : proposal.status === "refused" ? t("links.propose.refused", { host: proposal.host })
        : proposal.status === "expired" ? t("links.propose.expired", { host: proposal.host })
        : proposal.status === "cancelled" ? t("links.propose.cancelled", { host: proposal.host })
        : t("links.propose.failed", { host: proposal.host, reason: proposalErrorMessage(t, proposal.error ?? "unavailable") })}</p>
      {proposal.status === "waiting" ? <>
        <p className="text-muted">{t("links.propose.match")} <code data-linked-match="" className="whitespace-nowrap font-mono text-body font-bold text-primary">{proposal.match}</code></p>
        <div className="flex flex-wrap gap-2">
          <a data-linked-confirm="" href={proposal.confirmUrl} rel="noopener noreferrer" className="flex min-h-11 items-center rounded-[8px] bg-accent px-4 font-semibold text-white [overflow-wrap:anywhere]">{t("links.propose.open", { host: proposal.host })}</a>
          <button type="button" data-linked-propose-cancel="" disabled={busy} onClick={() => onCancel(proposal.id)} className="min-h-11 rounded-[8px] border border-border px-3 text-primary disabled:opacity-50">{t("common.cancel")}</button>
        </div>
      </> : null}
    </div>)}
  </div>;
}

export function VisibleProjects({ names }: { names: string[] }) {
  const { t } = useLocale();
  if (!names.length) return <p className="text-body text-secondary">{t("links.review.none")}</p>;
  return <section className="space-y-1">
    <h3 className="text-ui font-semibold">{t("links.review.visible")}</h3>
    <ul className="flex flex-wrap gap-1.5 text-ui" data-link-visible="">
      {names.map((name, i) => <li key={i} className="min-w-0 rounded-md bg-sunken px-2 py-1 [overflow-wrap:anywhere]"><bdi>{name}</bdi></li>)}
    </ul>
  </section>;
}

type Preview = { visible: string[]; known: boolean; id: string; origin: string; here: string; name: string; project?: string; match: string };
async function command(body: object) {
  const response = await fetch("/api/links/connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return await response.json() as { preview?: Preview; acceptHere?: string; proposal?: ProposalView; error?: string };
}

export function LinkReview({ hint, onClose }: { hint: LinkHint; onClose(): void }) {
  const { t } = useLocale();
  const [legatus, setLegatus] = useState(true);
  const [changed, setChanged] = useState(false);
  const [preview, show] = useState<Preview>();
  const [error, fail] = useState<string>();
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  const pending = useRef<string | null>(null);
  const cancel = () => {
    const id = pending.current;
    pending.current = null;
    if (id) void command({ action: "cancel", id }).catch(() => {});
  };
  useEffect(() => {
    let active = true;
    live.current = true;
    void Promise.resolve().then(async () => {
      if (!active || window.top !== window) return;
      const result = await command({ action: "preview", ...hint });
      if (!active) {
        if (result.preview) await command({ action: "cancel", id: result.preview.id });
        return;
      }
      if (result.acceptHere && result.acceptHere === window.location.origin) {
        fail("home");
        if (!window.matchMedia("(pointer: coarse)").matches) {
          // A failed top-level navigation destroys the guidance. Check the
          // default listener without sending this site's address or cookies.
          const home = "http://127.0.0.1:8898/";
          try {
            await fetch(home + "api/ready", { mode: "no-cors", credentials: "omit",
              referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(2500) });
          } catch { return; }
          if (active) window.location.assign(home + "#link=" + encodeURIComponent(result.acceptHere));
        }
      } else if (result.preview) {
        pending.current = result.preview.id;
        show(result.preview);
      } else fail(result.error ?? "unavailable");
    }).catch(() => { if (active) fail("unavailable"); });
    return () => { active = false; live.current = false; cancel(); };
  }, [hint]);

  const allow = async () => {
    if (!preview || pending.current !== preview.id || window.top !== window) return;
    pending.current = null;
    setBusy(true);
    let proposal: ProposalView | undefined;
    try {
      const result = await command({ action: "allow", id: preview.id, legatus });
      if (!live.current) return;
      if (result.preview) {
        pending.current = result.preview.id;
        show(result.preview);
        setChanged(true);
        setBusy(false);
        return;
      }
      if (result.error) { fail(result.error); return; }
      proposal = result.proposal;
    } catch {
      if (!live.current) return;
      // A lost response can leave the poller running. Never start a second request.
      const saved = await fetch("/api/links/connect", { cache: "no-store" }).then(r => r.json()).catch(() => null) as
        { proposals: ProposalView[]; peers: { url: string; state: string }[] } | null;
      if (!live.current) return;
      proposal = saved?.proposals?.find(row => row.url === preview.origin && row.match === preview.match);
      if (saved?.peers?.some(row => row.url === preview.origin && row.state !== "revoked")) { fail("already-linked"); return; }
    }
    if (proposal?.url !== preview.origin || proposal.match !== preview.match || !proposal.confirmUrl ||
      !proposal.confirmUrl.startsWith(preview.origin + "/links/authorize?request=")) { fail("unavailable"); return; }
    window.location.assign(proposal.confirmUrl);
  };

  if (error) return <p role="alert" className="text-body text-primary">{error === "home" ? t("links.review.home")
    : error === "expired" ? t("links.review.expired") : proposalErrorMessage(t, error)}</p>;
  if (!preview) return <p role="status" className="text-body text-secondary">{t("links.review.checking")}</p>;
  return <div className="space-y-3 text-body text-primary [overflow-wrap:anywhere]">
    <h3 className="text-title font-bold">{t("links.review.title")}</h3>
    <dl className="space-y-3">
      <div><dt className="text-ui text-secondary">{t("links.review.here")}</dt><dd className="font-semibold"><bdi>{preview.here}</bdi></dd></div>
      <div><dt className="text-ui text-secondary">{t("links.review.there")}</dt><dd className="text-secondary"><bdi>{preview.name}</bdi></dd>
        <dd className="mt-2 text-ui text-secondary">{t(preview.origin.startsWith("https:") ? "links.review.verified" : "links.review.local")}</dd>
        <dd><bdi dir="ltr" className="font-mono text-title font-bold text-primary">{preview.origin}</bdi></dd>
      </div>
    </dl>
    <p className="text-ui font-medium">{t(preview.known ? "links.review.known" : "links.review.new")}</p>
    <div className="space-y-1 rounded-[8px] border border-border bg-sunken px-3 py-2">
      <p className="text-ui text-secondary">{t("links.review.compare")}</p>
      <code className="font-mono text-title font-bold tracking-wide">{preview.match}</code>
    </div>
    {preview.project && <p>{t("links.review.project", { project: preview.project })}</p>}
    {changed && <p role="alert" className="text-ui text-warning">{t("links.review.changed")}</p>}
    <VisibleProjects names={preview.visible ?? []} />
    <label className="flex min-h-11 items-center gap-2 text-ui">
      <input type="checkbox" className="size-4 shrink-0 accent-brand" checked={legatus} disabled={busy}
        onChange={event => setLegatus(event.target.checked)} />
      {t("links.review.legatus")}
    </label>
    <div className="flex flex-wrap gap-2 text-ui font-semibold">
      <button type="button" data-link-allow="" disabled={busy} onClick={() => void allow()} className="min-h-11 rounded-[8px] bg-brand px-4 text-on-brand disabled:opacity-55 max-sm:w-full">{t("links.review.allow")}</button>
      <button type="button" data-link-cancel="" disabled={busy} onClick={() => { cancel(); onClose(); }} className="min-h-11 rounded-[8px] border border-border px-4 max-sm:w-full">{t("common.cancel")}</button>
    </div>
  </div>;
}
