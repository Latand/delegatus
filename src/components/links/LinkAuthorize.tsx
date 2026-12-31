"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";
import { VisibleProjects } from "./LinkProposeForm";
import type { LinkRequestView } from "@/lib/links/linkRequests";

const BUTTON = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[8px] border px-3.5 text-ui font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-55 pointer-coarse:h-11 max-sm:h-11 max-sm:w-full";
const PRIMARY = `${BUTTON} border-brand bg-brand text-on-brand hover:enabled:opacity-90 focus-visible:ring-accent/40`;
const QUIET = `${BUTTON} border-border bg-card text-primary hover:enabled:bg-sunken focus-visible:ring-accent/40`;

type Load = { kind: "signed-in" } | { kind: "loading" } | { kind: "view"; view: LinkRequestView } | { kind: "missing" } | { kind: "owner" } | { kind: "failed" };

function Page({ children }: { children: ReactNode }) {
  return <main data-link-authorize="" className="h-dvh overflow-y-auto bg-canvas px-4 pb-6 pt-4 text-primary text-pretty sm:px-8 sm:pt-6">
    <div className="mx-auto max-w-xl"><article className="flex flex-col gap-4 rounded-surface border border-border bg-card px-4 pb-4 pt-4 shadow-1 sm:px-5">{children}</article></div>
  </main>;
}
const Heading = ({ children }: { children: ReactNode }) => <h1 data-link-authorize-heading="" className="text-title font-bold leading-snug text-balance text-primary [overflow-wrap:anywhere]">{children}</h1>;
const Line = ({ children, tone = "text-secondary" }: { children: ReactNode; tone?: string }) => <p className={`text-body ${tone} [overflow-wrap:anywhere]`}>{children}</p>;
/* A plain link, as the other standalone pages' back links are: the board is a full page load from here. */
const Home = ({ className, children }: { className: string; children: ReactNode }) => (
  // eslint-disable-next-line @next/next/no-html-link-for-pages
  <a className={className} href="/">{children}</a>
);

/** What one read of the request found; null when the read was abandoned. */
async function readRequest(id: string, signal?: AbortSignal): Promise<Load | null> {
  try {
    const response = await fetch(`/api/links/authorize?request=${encodeURIComponent(id)}`, { cache: "no-store", signal });
    if (response.status === 401 || response.status === 403) return { kind: "owner" };
    if (response.status === 404) return { kind: "missing" };
    if (!response.ok) throw new Error("unavailable");
    const view = await response.json() as LinkRequestView;
    return signal?.aborted ? null : { kind: "view", view };
  } catch { return signal?.aborted ? null : { kind: "failed" }; }
}
/** A read that failed leaves the request already shown on the page. */
const next = (read: Load | null) => (held: Load): Load => !read || (read.kind === "failed" && held.kind === "view") ? held : read;

/**
 * The one confirmation of one-click linking (docs/design/linked-installs.md
 * M.14): this install's operator answers the request its address names. The
 * other install collects the pairing code by itself; none is shown here.
 */
export function LinkAuthorize() {
  const { t, locale } = useLocale();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [busy, setBusy] = useState<"link" | "refuse" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unshared, setUnshared] = useState<ReadonlySet<string>>(new Set());
  const request = useRef("");
  const login = useRef<Promise<boolean> | null>(null);

  const read = useCallback(() => readRequest(request.current).then((found) => setLoad(next(found))), []);
  useEffect(() => {
    const controller = new AbortController();
    if (window.top === window && window.location.hash.startsWith("#owner=")) {
      const proof = window.location.hash.slice(7);
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      login.current = fetch("/api/links/owner", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(proof) }).then(response => response.ok, () => false);
    }
    if (login.current) {
      void login.current.then(ok => { if (!controller.signal.aborted) setLoad({ kind: ok ? "signed-in" : "owner" }); });
      return () => controller.abort();
    }
    request.current = new URLSearchParams(window.location.search).get("request") ?? "";
    void readRequest(request.current, controller.signal).then((found) => setLoad(next(found)));
    return () => controller.abort();
  }, []);
  const state = load.kind === "view" ? load.view.state : null;
  // After the press the other install collects its code; the page follows it.
  useEffect(() => {
    if (state !== "approved") return;
    const poll = window.setInterval(() => void read(), 2000);
    return () => window.clearInterval(poll);
  }, [state, read]);

  const decide = async (view: LinkRequestView, decision: "link" | "refuse") => {
    if (busy || window.top !== window) return;
    setBusy(decision);
    setError(null);
    const share = view.projects.filter((project) => project.here && !unshared.has(project.key)).map((project) => project.key);
    try {
      const response = await fetch("/api/links/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request: view.id, decision, ...(decision === "link" ? { share, review: view.review } : {}) }) });
      const result = await response.json().catch(() => ({})) as LinkRequestView & { error?: string };
      if (response.ok) { setLoad({ kind: "view", view: result }); return; }
      setError(result.error ?? "unavailable");
      await read();
    } catch { setError("unavailable"); }
    finally { setBusy(null); }
  };

  if (load.kind === "signed-in") return <Page><p role="status">{t("links.confirm.signedIn")}</p></Page>;
  if (load.kind === "loading") return <Page><p role="status" className="text-body text-muted">{t("links.confirm.loading")}</p></Page>;
  if (load.kind === "missing") return <Page><p role="status" data-link-authorize-state="missing" className="text-body text-secondary">{t("links.confirm.notFound")}</p></Page>;
  if (load.kind === "owner") {
    const back = typeof window === "undefined" ? "/links/authorize" : window.location.pathname + window.location.search;
    return <Page>
      <p role="alert" data-link-authorize-state="owner" className="text-body text-secondary">{t("links.confirm.owner")}</p>
      <a className={`${PRIMARY} self-start max-sm:self-stretch`} href={`/sign-in?next=${encodeURIComponent(back)}`}>{t("links.confirm.signIn")}</a>
    </Page>;
  }
  if (load.kind === "failed") return <Page>
    <p role="alert" data-link-authorize-state="failed" className="text-body text-secondary">{t("links.confirm.failed")}</p>
    <button type="button" className={`${QUIET} self-start max-sm:self-stretch`} onClick={() => { setLoad({ kind: "loading" }); void read(); }}>{t("links.confirm.retry")}</button>
  </Page>;

  const view = load.view;
  const here = view.here.label, peer = view.peer;
  const different = view.requestedName && view.requestedName !== here;
  const blocked = view.refusal ?? (error && error !== "unavailable" && error !== "already-decided" && error !== "expired" && error !== "sharing-changed" ? error : null);
  return <Page>
    <Heading>{t("links.confirm.title")}</Heading>
    <dl className="space-y-3 text-body [overflow-wrap:anywhere]">
      <div><dt className="text-ui text-secondary">{t("links.confirm.caller")}</dt><dd className="font-semibold"><bdi>{peer}</bdi></dd></div>
      {different ? <div data-link-name-comparison="" className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-[8px] border border-border p-3">
        <dt className="text-ui text-secondary">{t("links.review.there")}</dt>
        <dd className="col-start-1 row-start-2 text-secondary"><bdi>{view.requestedName}</bdi></dd>
        <dt className="col-start-2 row-start-1 text-ui text-secondary">{t("links.confirm.reported")}</dt>
        <dd className="col-start-2 row-start-2 font-semibold"><bdi>{here}</bdi></dd>
      </div> : <div><dt className="text-ui text-secondary">{t("links.confirm.reported")}</dt><dd className="font-semibold"><bdi>{here}</bdi></dd></div>}
    </dl>
    {view.state === "pending" ? <>
      <div className="flex flex-col gap-1 rounded-[8px] border border-border bg-sunken px-3 py-2">
        <p className="text-ui text-secondary">{t("links.confirm.match")}</p>
        <code data-link-authorize-match="" className="whitespace-nowrap font-mono text-title font-bold tracking-wide text-primary">{view.match}</code>
        <p className="text-ui text-muted">{t("links.confirm.own")}</p>
        <p className="text-ui text-muted">{t("links.confirm.install", { id: view.peerId, time: new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date(view.expiresAt)) })}</p>
      </div>
      {view.projects.length ? <ul className="flex flex-col gap-1">
        {view.projects.map((project) => <li key={project.key} data-link-authorize-project={project.key} className="text-ui text-primary">
          {project.shared ? <Line tone="text-muted">{t("links.confirm.shared", { name: project.name })}</Line>
            : !project.here ? <Line tone="text-muted">{t("links.confirm.notHere", { name: project.name })}</Line>
              : <label className="flex min-h-11 items-center gap-3"><input type="checkbox" checked={!unshared.has(project.key)} disabled={busy !== null}
                onChange={(event) => setUnshared((held) => { const next = new Set(held); if (event.target.checked) next.delete(project.key); else next.add(project.key); return next; })} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{t("links.confirm.share", { name: project.name })}</span></label>}
        </li>)}
      </ul> : null}
      {blocked ? <div role="alert" data-link-authorize-blocked={blocked} className="flex flex-col gap-1 rounded-[8px] bg-danger-soft px-3 py-2 text-ui text-danger">
        <p className="font-semibold">{t("links.confirm.blocked")}</p>
        <p>{blocked === "staging" ? t("links.error.staging") : t(`links.state.${blocked}` as MessageKey)}</p>
        <p>{t("links.confirm.fix")}</p>
      </div> : null}
      {error === "unavailable" ? <p role="alert" className="text-ui text-danger">{t("links.confirm.failed")}</p> : null}
      {error === "sharing-changed" && <p role="alert" className="text-ui text-warning">{t("links.review.changed")}</p>}
      <VisibleProjects names={[...(view.visible ?? []), ...view.projects.filter(p => p.here && !p.shared && !unshared.has(p.key)).map(p => p.name)]} />
      <p className="text-ui">{t(view.legatus ? "links.review.legatus" : "links.review.noLegatus")}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-link-authorize-link="" disabled={busy !== null || view.refusal !== null} aria-busy={busy === "link" || undefined} className={PRIMARY} onClick={() => void decide(view, "link")}>
          {busy === "link" ? t("links.confirm.linking") : t("links.confirm.link")}
        </button>
        <button type="button" data-link-authorize-refuse="" disabled={busy !== null} className={QUIET} onClick={() => void decide(view, "refuse")}>{t("links.confirm.refuse")}</button>
        {blocked ? <Home className={QUIET}>{t("links.confirm.open")}</Home> : null}
      </div>
    </> : <>
      <p role="status" data-link-authorize-state={view.state} className={`text-body ${view.state === "approved" || view.state === "linked" ? "text-success" : "text-secondary"}`}>
        {t(`links.confirm.${view.state}` as MessageKey, { peer })}
      </p>
      <Home className={`${QUIET} self-start max-sm:self-stretch`}>{t("links.confirm.open")}</Home>
    </>}
  </Page>;
}
