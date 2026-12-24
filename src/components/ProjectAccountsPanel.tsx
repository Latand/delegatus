"use client";

import { Star } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

import { accountNoticeText, type AccountOption, type EngineAccountsState } from "@/hooks/useEngineAccounts";
import { requestAccountPanel } from "@/lib/accounts/openPanel";
import { type TFunction, useLocale } from "@/lib/i18n";
import { quotaReadingFromAccountLimits, reconcileQuotaReadings, type ReconciledQuotaWindow } from "@/lib/rateLimit";
import { Z } from "@/components/layers";

import { AccountRowOpening, revealRow } from "./AccountRowOpening";
import { AccountStatusDot, type AccountDotTone } from "./AccountStatusDot";
import { AccountWeekLine } from "./AccountWeekLine";
import { ChevronDown, ChevronRight, X } from "./icons";
import { useModalLayer } from "./modalLayer";
import type { ProjectAccountsSnapshot, ProjectAccountsStore } from "./projectAccountsStore";
import { accountObstacle, choiceAllows, projectChoice, toggledChoice, type AccountObstacle, type ProjectAccountsEngineView } from "./projectAccountsView";
import { formatQuotaAsOf, windowLabel } from "./rateLimit";
import { AccountRowsSkeleton } from "./skeletons";
import { engineTintOf } from "./utils";

/*
 * The accounts one project may use (docs/design/project-accounts.md). One list
 * of the engine's accounts, each on one row: a tick moves it between the two
 * groups and is saved at once, the words beside the name say which account
 * works now and which the next launch takes, and a press on the row opens it.
 * Adding, signing in, hiding, removing, providers and cleanup are the accounts
 * screen's (`AccountsPanel`).
 */

const OBSTACLE_KEY = {
  signed_out: "projectAccounts.signedOut",
  no_subscription: "projectAccounts.noSubscription",
  subscription_ended: "projectAccounts.subscriptionEnded",
  pending: "accounts.pendingLogin",
  provider_error: "accounts.provider.credentialError",
  auth_error: "accounts.auth.error",
} as const satisfies Record<AccountObstacle, Parameters<TFunction>[0]>;

const FAILURE_KEY = {
  changed: "projectAccounts.saveChanged",
  busy: "projectAccounts.saveBusy",
  damaged: "projectAccounts.saveDamaged",
  offline: "projectAccounts.saveOffline",
  refused: "projectAccounts.saveRefused",
} as const satisfies Record<NonNullable<ProjectAccountsSnapshot["failures"]["claude"]>, Parameters<TFunction>[0]>;

/** Below this share of a window its bar and number turn to the warning ink. */
const LOW = 10;

const FOCUS = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
const LINK = `inline-flex items-center gap-1.5 text-left font-semibold ${FOCUS}`;

/** The drawing's measures. The indent is where names end their controls: a tick and a dot. */
const DESK = {
  side: "px-[18px]", hit: "min-h-8", box: "h-8 w-8", rowEdge: "pl-[10px] pr-[18px]", rowPad: "pt-1 pb-2.5",
  under: "ml-[74px] mr-[45px]", gap: "gap-3", name: "text-title", windows: "gap-0.5", heading: "py-[7px]", details: "mt-2 gap-1",
  meter: "grid-cols-[64px_1fr_40px_58px] gap-2", any: "gap-3", fold: "min-h-10", effect: "pt-0.5 pb-3", caption: "text-ui",
  header: "gap-2 pl-[18px] pr-3 pt-2.5", close: "h-[30px] w-[30px]",
};
const PHONE: typeof DESK = {
  side: "px-3.5", hit: "min-h-11", box: "h-11 w-11", rowEdge: "pr-3.5", rowPad: "pb-1.5",
  under: "ml-[88px] mr-3.5", gap: "gap-1.5", name: "text-body", windows: "", heading: "py-[5px]", details: "mt-0.5",
  meter: "grid-cols-[56px_1fr_32px_54px] gap-1.5", any: "gap-5", fold: "min-h-11", effect: "pb-2", caption: "text-label",
  header: "gap-1.5 pl-3.5 pr-1.5", close: "h-11 w-11",
};

const clock = (at: number, locale: string) => new Date(at * 1000).toLocaleTimeString(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const day = (at: number, locale: string) => new Date(at * 1000).toLocaleDateString(locale === "uk" ? "uk-UA" : "en-GB", { day: "numeric", month: "short" });
const sameDay = (at: number, now: number) => new Date(at * 1000).toDateString() === new Date(now * 1000).toDateString();

type Window = { key: "weekly" | "session"; label: string; window: ReconciledQuotaWindow };

/** The account's general windows, the week first. A window whose length is not the usual one keeps its own name. */
function windowsOf(account: AccountOption, now: number, t: TFunction): Window[] {
  const quota = reconcileQuotaReadings(null, quotaReadingFromAccountLimits(account.limits), now);
  return (["weekly", "session"] as const).flatMap((key) => {
    const window = quota[key];
    if (!window) return [];
    const label = windowLabel(t, key, window.value.windowMinutes);
    return [{ key, window, label: label === t("limits.week") ? t("projectAccounts.weekly") : label === t("limits.5h") ? t("projectAccounts.fiveHours") : label }];
  });
}

const leftOf = (window: ReconciledQuotaWindow) => Math.max(0, Math.min(100, Math.round(100 - window.value.usedPercent)));

function Meter({ row, now, className }: { row: Window; now: number; className: string }) {
  const { locale } = useLocale();
  const left = leftOf(row.window);
  const low = left < LOW;
  const { resetsAt } = row.window.value;
  const renews = resetsAt === null || resetsAt <= now ? "" : row.key === "session" || sameDay(resetsAt, now) ? clock(resetsAt, locale) : day(resetsAt, locale);
  return (
    <span data-account-line data-limit-row={row.key} data-low={low ? "true" : undefined} className={`grid items-center ${className}`}>
      <span>{row.label}</span>
      <span role="meter" aria-label={row.label} aria-valuenow={left} aria-valuemin={0} aria-valuemax={100} className="h-[5px] overflow-hidden rounded-[3px] bg-border">
        <span className={`block h-full rounded-[inherit] ${low ? "bg-warning" : row.key === "weekly" ? "bg-accent" : "bg-muted"}`} style={{ width: `${left}%` }} />
      </span>
      <strong className={`text-right font-semibold ${low ? "text-warning" : "text-primary"}`}>{left}%</strong>
      <span className="whitespace-nowrap text-right">{renews}</span>
    </span>
  );
}

export function ProjectAccountsPanel({ state, store, snapshot, phone, onClose, onOpenAccounts, now: fixedNow }: {
  state: EngineAccountsState;
  store: ProjectAccountsStore;
  snapshot: ProjectAccountsSnapshot;
  phone: boolean;
  onClose: () => void;
  /** Hands over to the accounts screen, focused on one account. */
  onOpenAccounts?: (accountId: string) => void;
  /** Unix seconds, for a deterministic reading. */
  now?: number;
}) {
  const { t, locale } = useLocale();
  const engine = state.engine as "claude" | "codex";
  const engineName = engine === "claude" ? "Claude" : "Codex";
  const size = phone ? PHONE : DESK;
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [clockNow, setClockNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setClockNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, []);
  const now = fixedNow ?? clockNow;
  const [openId, setOpenId] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [lastOne, setLastOne] = useState(false);
  useModalLayer({ containerRef: dialog, onClose, lockScroll: phone });
  /* A failure said while the panel was open is not said again the next time. */
  useEffect(() => () => store.dismissFailure(engine), [store, engine]);

  const view: ProjectAccountsEngineView | null = snapshot.view?.engines.find((item) => item.engine === engine) ?? null;
  const failed = snapshot.failed && !view;
  const failure = snapshot.failures[engine];
  const choice = view ? projectChoice(view, snapshot.drafts[engine]) : null;
  const hidden = state.inactive ?? [];
  const listed = [...state.accounts, ...hidden].map((account) => account.id);
  /* The project's view is read every 30 seconds and the accounts once per tab,
     so an account added on another device is known here before it has a row. */
  const catalog = [...new Set([...listed, ...(view?.accounts ?? []).map((account) => account.accountId)])];
  const unlisted = catalog.filter((id) => !listed.includes(id)).join("\n");
  const ticked = (id: string) => choice !== null && choiceAllows(choice, id);
  /* Outside the workspace's list: not this project's to tick. */
  const isBarred = (id: string) => choice !== null && choice.workspace !== null && !choice.workspace.includes(id);
  const obstacleOf = (account: AccountOption) => accountObstacle(account, view?.unfit ?? []);
  const nextId = state.accounts.find((account) => account.id === view?.nextChosenAccountId && obstacleOf(account) === null && ticked(account.id))?.id ?? null;
  const loading = state.status === "loading" && listed.length === 0;

  /* The tab's accounts are read again as the panel opens, unless their first read is still under way,
     and whenever the project's view names one they lack. */
  const refreshAccounts = useRef(state.refresh);
  useEffect(() => { refreshAccounts.current = state.refresh; });
  const settled = state.status !== "loading";
  const opening = useRef(settled);
  useEffect(() => {
    if (!settled) return;
    if (opening.current || unlisted) void refreshAccounts.current();
    opening.current = false;
  }, [settled, unlisted]);

  /* A row that changed group keeps the focus and slides from where it was. */
  const moved = useRef<{ id: string; top: number } | null>(null);
  const rowOf = (id: string) => [...dialog.current?.querySelectorAll<HTMLElement>("[data-account-row]") ?? []].find((row) => row.dataset.accountRow === id) ?? null;
  const groups = catalog.map((id) => ticked(id) ? "1" : "0").join("");
  useLayoutEffect(() => {
    const move = moved.current;
    moved.current = null;
    const row = move && rowOf(move.id);
    if (!move || !row) return;
    row.querySelector<HTMLElement>("[data-account-choice]")?.focus({ preventScroll: true });
    revealRow(row);
    const by = move.top - row.getBoundingClientRect().top;
    if (by && typeof row.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      row.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 180, easing: "ease-out" });
    }
  }, [groups]);

  const choose = (accountIds: string[] | null) => {
    setLastOne(false);
    store.choose(engine, accountIds, catalog);
  };
  const toggle = (id: string) => {
    if (!choice) return;
    const next = toggledChoice(choice, id, catalog);
    if (!next) return setLastOne(true);
    const row = rowOf(id);
    if (row) moved.current = { id, top: row.getBoundingClientRect().top };
    choose(next);
  };
  const signIn = (accountId: string) => {
    /* The phone's accounts screen replaces this sheet; on the desktop the panel closes first and the rail answers. */
    if (!phone) onClose();
    (onOpenAccounts ?? ((id) => requestAccountPanel(engine, id)))(accountId);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (openId) setOpenId(null);
    else onClose();
  };

  const row = (account: AccountOption, asleep = false) => {
    const { id, label } = account;
    const obstacle = obstacleOf(account);
    const selected = ticked(id);
    const works = !asleep && obstacle === null && view?.carrying.some((item) => item.accountId === id) === true;
    const next = !asleep && nextId === id;
    const open = openId === id;
    const isDefault = id === state.active;
    const barred = isBarred(id);
    const windows = windowsOf(account, now, t);
    const week = windows.find((item) => item.key === "weekly");
    const low = windows.some((item) => leftOf(item.window) < LOW);
    const stale = windows.find((item) => item.window.stale);
    const named = works && view?.restricted && !view.allowed.some((item) => item.accountId === id) ? view.named.find((item) => item.accountId === id) : undefined;
    const word = asleep ? t("projectAccounts.hidden") : obstacle ? t(OBSTACLE_KEY[obstacle])
      : low ? t("projectAccounts.low") : account.authHealth === "authenticated" ? t("projectAccounts.available") : t("accounts.auth.unknown");
    const tone: AccountDotTone = obstacle === "pending" ? "pending" : asleep || obstacle === "signed_out" ? "hollow" : obstacle ? "danger"
      : low ? "warning" : account.authHealth === "authenticated" ? "success" : "muted";
    const stacked = phone && next;
    /* Said once for the panel, to a screen reader on the box, and again in the opened row. */
    const explained = barred && !choice?.inherited;
    const chevron = open ? <ChevronDown data-account-chevron className={`h-[15px] w-[15px] shrink-0 text-muted ${stacked ? "col-start-3 row-start-1 row-end-3" : ""}`} aria-hidden />
      : <ChevronRight data-account-chevron className={`h-[15px] w-[15px] shrink-0 text-muted ${stacked ? "col-start-3 row-start-1 row-end-3" : ""}`} aria-hidden />;
    return (
      <article key={id} data-account-row={id} data-open={open ? "true" : undefined} data-current={works ? "true" : undefined} data-next={next ? "true" : undefined}
        className={`relative border-t border-border [h3+&]:border-t-0 ${size.rowPad} ${open ? "bg-quiet" : ""}`}>
        <div data-account-head className={`flex items-center ${size.rowEdge}`}>
          {choice ? (
            <label className={`flex shrink-0 items-center justify-center rounded-control ${size.box} ${choice.inherited || barred ? "" : "cursor-pointer hover:bg-sunken"}`}>
              <input type="checkbox" data-account-choice checked={selected} disabled={choice.inherited || barred} onChange={() => toggle(id)}
                aria-label={t("projectAccounts.tick", { label })} aria-describedby={explained ? `${titleId}-${id}` : undefined}
                className="h-4 w-4 shrink-0 cursor-[inherit] accent-accent focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-accent" />
              {explained ? <span id={`${titleId}-${id}`} hidden>{t("projectAccounts.barred")}</span> : null}
            </label>
          ) : <span className={`shrink-0 ${size.box}`} />}
          <span className={`flex shrink-0 items-center justify-center ${size.box}`}>
            <AccountStatusDot accountId={id} label={label} word={word} tone={tone} plan={null} phone={phone} idShown={false}
              note={stale ? formatQuotaAsOf(stale.window.observedAt, locale, now * 1000) : null} />
          </span>
          <button type="button" data-account-toggle={id} aria-expanded={open} onClick={() => setOpenId(open ? null : id)}
            className={`min-w-0 flex-1 cursor-pointer items-center text-left font-semibold hover:text-accent ${FOCUS} ${size.hit} ${size.gap} ${stacked ? "grid grid-cols-[1fr_auto_15px] gap-y-0.5 py-2.5" : "flex"}`}>
            <span data-account-name className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${size.name} ${stacked ? "col-span-2" : ""}`}>
              {label}
              {isDefault ? <Star data-account-default size={13} fill="currentColor" className="ml-1.5 inline-block align-[-1px] text-muted" role="img" aria-label={t("projectAccounts.isDefault", { engine: engineName })} /> : null}
            </span>
            {works || next ? (
              <span data-account-assignment className={`shrink-0 text-ui text-accent ${stacked ? "col-span-2" : "text-right"}`}>
                {works ? <span className="block text-success">{t("projectAccounts.working")}</span> : null}
                {next ? <span className="block">{t("projectAccounts.next")}</span> : null}
              </span>
            ) : null}
            {chevron}
          </button>
        </div>
        <div className={`grid text-ui text-secondary ${size.under} ${size.windows} ${works && next && !phone ? "mt-[7px]" : ""} ${stale ? "opacity-70" : ""}`}>
          {obstacle || windows.length === 0 ? <span data-account-line data-account-reason={obstacle ?? "no_data"}>{t(obstacle ? OBSTACLE_KEY[obstacle] : "projectAccounts.noData")}</span> : (
            <>
              {week ? null : <span data-account-line data-limit-row="weekly" className={`grid items-center ${size.meter}`}><span>{t("projectAccounts.weekly")}</span><span>{t("projectAccounts.noData")}</span></span>}
              {windows.map((item) => <Meter key={item.key} row={item} now={now} className={size.meter} />)}
            </>
          )}
        </div>
        {named ? <div data-account-line data-account-named={named.how} className={`mt-1 text-ui text-secondary ${size.under}`}>{namedText(named, now, locale, t)}</div> : null}
        {asleep ? (
          <div data-account-line className={`mt-1 flex items-center justify-between gap-2 text-ui text-secondary ${size.under}`}>
            <span data-account-reason="hidden">{t("projectAccounts.hidden")}</span>
            {state.setInactive ? <button type="button" data-account-show={id} disabled={state.mutation !== null} aria-label={t("accounts.inactive.showAria", { label })} onClick={() => void state.setInactive!(id, false)}
              className={`${LINK} text-accent disabled:opacity-45 ${size.hit} ${phone ? "min-w-11 justify-end" : ""}`}>{t("accounts.inactive.show")}</button> : null}
          </div>
        ) : null}
        {/* The indent is outside: the opening draws a few pixels past its own sides for focus rings. */}
        <div className={size.under}><AccountRowOpening open={open} phone={phone} onOpened={() => { const opened = rowOf(id); if (opened) revealRow(opened); }}>
          {/* One line per fact or control; a line added here needs nothing else. */}
          <div data-account-details={id} className={`flex flex-col text-ui text-secondary ${size.details}`}>
            {explained ? <span data-account-line data-account-barred className={`flex items-center ${phone ? "min-h-10" : "min-h-[22px]"}`}>{t("projectAccounts.barred")}</span> : null}
            <AccountWeekLine engine={engine} accountId={id} phone={phone} />
            {isDefault ? <span data-account-line className={`flex items-center ${phone ? "min-h-11" : "min-h-[22px]"}`}>{t("projectAccounts.isDefault", { engine: engineName })}</span>
              : !asleep && obstacle === null ? (
                <button type="button" data-account-make-default={id} disabled={state.mutation !== null} onClick={() => void state.select(id)}
                  className={`${LINK} self-start text-primary hover:text-accent disabled:opacity-45 ${size.hit}`}>
                  <Star size={14} aria-hidden />{t("projectAccounts.makeDefault", { engine: engineName })}
                </button>
              ) : null}
            {!asleep && (obstacle === "signed_out" || obstacle === "auth_error" || obstacle === "provider_error") && !offerSignIn ? (
              <button type="button" data-account-sign-in={id} onClick={() => signIn(id)} className={`${LINK} self-start text-accent ${size.hit}`}>{t("projectAccounts.signIn")}</button>
            ) : null}
          </div>
        </AccountRowOpening></div>
      </article>
    );
  };
  const heading = (key: string, title: string, count: number) => (
    <h3 key={key} data-account-group={key} className={`flex items-center gap-2 border-t border-border bg-sunken text-ui font-semibold text-secondary ${size.side} ${size.heading}`}>
      {title}{count ? <span className="font-medium text-muted">{count}</span> : null}
    </h3>
  );

  const here = state.accounts.filter((account) => ticked(account.id));
  const elsewhere = state.accounts.filter((account) => !ticked(account.id));
  const anyBarred = [...state.accounts, ...(showHidden ? hidden : [])].some((account) => isBarred(account.id));
  /* Said only on the server's word, and never over a tick still on its way to it. */
  const noneReady = view !== null && !view.launchable && snapshot.drafts[engine] === undefined && !loading;
  const canSignIn = (account: AccountOption) => ["signed_out", "auth_error", "provider_error"].includes(obstacleOf(account) ?? "");
  const signInTarget = noneReady ? here.find(canSignIn)?.id ?? (listed.length === 0 ? state.active || "" : null) : null;
  const offerSignIn = signInTarget !== null;
  const notice = state.notice?.kind === "error" && (state.notice.operation === "switch" || state.notice.operation === "show") ? state.notice : null;
  const line = `border-t border-border py-2 ${size.side}`;
  /* What a tick is answered with stays in sight under the header, however far the list is scrolled. */
  const alert = (key: string, text: string, action?: ReactNode) => (
    <p key={key} role="alert" data-project-accounts-alert={key} className={`${key === "last" || key === "save" ? `sticky z-[1] bg-card ${phone ? "top-11" : "top-10"}` : ""} flex items-center justify-between gap-3 text-danger ${line}`}><span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>{action}</p>
  );
  const retry = (run: () => void) => <button type="button" data-project-accounts-retry onClick={run} className={`${LINK} shrink-0 justify-end text-accent ${size.hit} ${phone ? "min-w-11" : ""}`}>{t("accounts.retry")}</button>;

  return (
    <div
      ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={onKeyDown}
      data-project-accounts-panel={engine} data-accounts-scroller
      className="flex max-h-[inherit] w-full flex-col overflow-y-auto overflow-x-hidden overscroll-contain rounded-[14px] border border-border bg-card text-body leading-[18px] text-primary shadow-2 outline-none [font-variant-numeric:tabular-nums]"
    >
      <header className={`sticky top-0 z-[2] flex shrink-0 items-center rounded-t-[14px] bg-card ${size.header}`}>
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: engineTintOf(engine).color } as CSSProperties} />
        <h2 id={titleId} className="min-w-0 truncate text-title font-bold">{t("accounts.titleFor", { engine: engineName })}</h2>
        <span className={`ml-auto whitespace-nowrap text-secondary ${size.caption}`}>{t("projectAccounts.caption")}</span>
        <button type="button" aria-label={t("accounts.close")} onClick={onClose} className={`flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-primary ${FOCUS} ${size.close}`}>
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </header>
      <div className="shrink-0 pb-1">
        <p data-project-accounts-effect className={`text-ui text-balance text-secondary ${size.side} ${size.effect}`}>{t("projectAccounts.effect")}</p>
        {failed ? alert("load", t("projectAccounts.loadFailed"), retry(() => void store.read())) : null}
        {choice?.inherited || (choice && choice.workspace) ? <p role="status" data-project-accounts-inherited className={line}>{t(choice.inherited ? "projectAccounts.inherited" : anyBarred ? "projectAccounts.withinWorkspaceBarred" : "projectAccounts.withinWorkspace")}</p> : null}
        {choice && !choice.workspace ? (
          <label className={`flex min-h-11 cursor-pointer items-center border-t border-border font-semibold hover:text-accent ${size.side} ${size.any}`}>
            <input type="checkbox" data-account-any checked={choice.ids === null} disabled={listed.length === 0} onChange={() => choose(choice.ids === null ? catalog : null)}
              className="h-4 w-4 shrink-0 cursor-pointer accent-accent disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-accent" />
            {t("projectAccounts.anyAccount")}
          </label>
        ) : null}
        {lastOne ? alert("last", t("projectAccounts.keepOne")) : failure ? alert("save", t(FAILURE_KEY[failure])) : null}
        {notice ? alert("notice", accountNoticeText(t, notice), notice.action ? retry(() => void state.retryNotice()) : undefined) : null}
        {state.status === "error" && listed.length === 0 ? alert("accounts", t("accounts.refreshFailed"), retry(() => void state.refresh())) : null}
        {noneReady ? (
          <div role="status" data-project-accounts-none className={`flex items-center justify-between gap-2 ${line}`}>
            <span>{t("projectAccounts.noneReady")}</span>
            {offerSignIn ? <button type="button" data-project-accounts-sign-in onClick={() => signIn(signInTarget)}
              className={`inline-flex shrink-0 items-center rounded-control bg-brand px-3.5 py-1.5 font-semibold text-on-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${size.hit}`}>{t("projectAccounts.signIn")}</button> : null}
          </div>
        ) : view?.idle ? <p role="status" data-project-accounts-idle className={line}>{t("projectAccounts.idle", { engine: engineName })}</p> : null}
        {loading || (!view && !failed) ? <AccountRowsSkeleton className="px-1.5 py-1" /> : choice ? (
          <>
            {here.length ? [heading("here", t("projectAccounts.here"), here.length), ...here.map((account) => row(account)),
              ...(elsewhere.length ? [heading("elsewhere", t("projectAccounts.elsewhere"), elsewhere.length), ...elsewhere.map((account) => row(account))] : [])]
              : elsewhere.length ? [heading("elsewhere", t("projectAccounts.elsewhere"), elsewhere.length), ...elsewhere.map((account) => row(account))] : null}
          </>
        ) : state.accounts.map((account) => row(account))}
        {hidden.length && (view || failed) ? (
          <>
            <button type="button" data-project-accounts-hidden aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}
              className={`flex w-full cursor-pointer items-center gap-2 border-t border-border text-left text-ui font-semibold text-secondary hover:text-accent ${FOCUS} ${size.side} ${size.fold}`}>
              {showHidden ? <ChevronDown className="h-[15px] w-[15px] shrink-0" aria-hidden /> : <ChevronRight className="h-[15px] w-[15px] shrink-0" aria-hidden />}
              {t("accounts.inactive.group")}<span className="ml-auto font-medium text-muted">{hidden.length}</span>
            </button>
            {showHidden ? hidden.map((account) => row(account, true)) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Who put the open turn on an account outside the project's list, and when. */
function namedText(named: ProjectAccountsEngineView["named"][number], now: number, locale: string, t: TFunction): string {
  const at = Date.parse(named.at) / 1000;
  const when = sameDay(at, now) ? t("projectAccounts.atTime", { time: clock(at, locale) }) : t("projectAccounts.atDay", { day: day(at, locale), time: clock(at, locale) });
  return t(named.actor === "agent" ? "projectAccounts.namedByAgent" : named.how === "launch" ? "projectAccounts.namedAtLaunch" : "projectAccounts.namedByMove", { when });
}

/** Where the panel stands: under its trigger on the desktop, inside the window
    whatever side the trigger is on; over the screen, under the bar, on a phone. */
export function ProjectAccountsPanelFrame({ phone, onClose, children }: { phone: boolean; onClose: () => void; children: ReactNode }) {
  const { t } = useLocale();
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ left: 0, top: "calc(100% + 12px)" });
  useLayoutEffect(() => {
    if (phone) return undefined;
    const fit = () => {
      const anchor = box.current?.parentElement?.getBoundingClientRect();
      if (!anchor) return;
      const panel = box.current!.firstElementChild as HTMLElement;
      const parts = [...panel.children].reduce((sum, part) => sum + part.getBoundingClientRect().height, 0);
      const height = Math.ceil(parts) + panel.offsetHeight - panel.clientHeight;
      const width = Math.min(512, window.innerWidth - 16);
      const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - 8));
      /* Rows that do not fit under the trigger lift the panel; it scrolls only when the window is shorter than its rows. */
      const top = Math.max(8, Math.min(anchor.bottom + 12, window.innerHeight - 8 - height));
      const next = { width, left: left - anchor.left, top: top - anchor.top, maxHeight: window.innerHeight - top - 8 };
      setPlace((now) => now.width === next.width && now.left === next.left && now.top === next.top && now.maxHeight === next.maxHeight ? now : next);
    };
    fit();
    window.addEventListener("resize", fit);
    /* The rows change height as one opens or the list changes; a panel at its limit keeps its own. */
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    for (const part of box.current?.firstElementChild?.children ?? []) observer?.observe(part);
    return () => { window.removeEventListener("resize", fit); observer?.disconnect(); };
  }, [phone]);
  if (!phone) return <div ref={box} className={`absolute ${Z.modal} flex w-[min(512px,calc(100vw-16px))]`} style={place}>{children}</div>;
  return (
    <>
      <button type="button" aria-hidden tabIndex={-1} aria-label={t("accounts.close")} onClick={onClose} className={`fixed inset-0 ${Z.modal} cursor-default`} />
      <div className={`fixed inset-x-2 top-[calc(56px+env(safe-area-inset-top,0px))] ${Z.modal} flex max-h-[calc(100dvh-64px-env(safe-area-inset-top,0px))]`}>{children}</div>
    </>
  );
}
