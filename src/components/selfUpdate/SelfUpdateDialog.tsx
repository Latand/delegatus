"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Z } from "@/components/layers";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { navigateToFragment } from "@/lib/navigation/fragmentNavigation";
import type { Snapshot } from "@/lib/selfUpdate/types";

import { OPEN_SELF_UPDATE_EVENT } from "./openSelfUpdate";
import { SelfUpdateConfirm } from "./SelfUpdateConfirm";
import { actionError, offeredRevision, targetText, type ActionResponse } from "./selfUpdateCopy";
import { SelfUpdateView, type ActionOutcome, type ViewActions, type ViewState } from "./SelfUpdateView";
import { selfUpdateTicket, useSelfUpdateFeed } from "./useSelfUpdateFeed";

/**
 * The Update surface (#2007): how this install updates itself, reached from
 * the rail menu and the phone's menus. One dialog on the desktop and a full
 * screen on the phone, like the setup guide beside it. The body is
 * `SelfUpdateView`; this shell owns the feed, the actions and the one thing a
 * surface served by the process it restarts has to handle: after "Restart
 * web" nothing answers for a while, and what answers afterwards is a newer
 * server than the one this page came from.
 */

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const UPDATE_INTENT_KEY = "delegatus.self-update.intent.v1";

function savedUpdateKey(): string {
  try {
    const saved = localStorage.getItem(UPDATE_INTENT_KEY);
    if (saved && /^[A-Za-z0-9-]{1,64}$/.test(saved)) return saved;
    const key = newKey();
    localStorage.setItem(UPDATE_INTENT_KEY, key);
    return key;
  } catch {
    return newKey();
  }
}

function clearUpdateKey(key: string): void {
  try { if (localStorage.getItem(UPDATE_INTENT_KEY) === key) localStorage.removeItem(UPDATE_INTENT_KEY); }
  catch { /* Storage may be unavailable in a restricted browser context. */ }
}

function useClock(serverTime?: string): number {
  const [now, setNow] = useState(() => Date.now());
  const [calibration, setCalibration] = useState({ serverTime, offset: 0 });
  if (serverTime !== calibration.serverTime) setCalibration({ serverTime, offset: serverTime ? Date.parse(serverTime) - now : 0 });
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);
  return now + calibration.offset;
}

/** Scrolls the outcome lines a card drew into the dialog's scroller by the
    shortest move, so a card already in view travels no further than the
    answer needs. */
function showOutcome(panel: HTMLElement | null, section: "update" | "install-action") {
  const lines = panel?.querySelectorAll(`[data-section="${section}"] [data-error="action"], [data-section="${section}"] [data-warning="optional-checks"]`);
  if (!lines?.length) return;
  const first = lines[0]!;
  const last = lines[lines.length - 1]!;
  first.scrollIntoView({ block: "nearest" });
  if (last !== first) last.scrollIntoView({ block: "nearest" });
}

export function SelfUpdateDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const feed = useSelfUpdateFeed();
  const s = feed.snapshot;
  const [armed, setArmed] = useState(false);
  /* The apply action waiting on the confirmation; null while none is asked. */
  const [confirming, setConfirming] = useState<"update" | "retry" | "install-action" | null>(null);
  const [openLogs, setOpenLogs] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  /* What each action ended in, kept with the action that produced it: the
     Update card's own (Update and Retry, key "update", and the update agent,
     key "agent") and the install action's apart from every other action's. An answer is written when it
     arrives, possibly after the person started another action, so it cannot go
     by whichever action began last. */
  const [outcomes, setOutcomes] = useState<Partial<Record<"update" | "install-action" | "header", ActionOutcome>>>({});
  const [webRestart, setWebRestart] = useState<{ pid: number | null } | null>(null);
  const [firstWebPid, setFirstWebPid] = useState<number | null | undefined>(undefined);
  const panelRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(true);
  useEffect(() => {
    openRef.current = true;
    return () => { openRef.current = false; };
  }, []);
  const [autoDrawn, setAutoDrawn] = useState<boolean | null>(null);
  const autoOut = useRef(false);
  const now = useClock(s?.meta.serverTime);

  if (s && firstWebPid === undefined) setFirstWebPid(s.processes.web.pid);
  if (s?.busy === "restart-runtime-host" && armed) setArmed(false);
  /* Something else began updating or restarting: the question is moot. */
  if (s && s.busy !== null && confirming) setConfirming(null);

  /* A web restart is over once a different web process answers healthy. */
  const web = s?.processes.web;
  const replaced = Boolean(web && web.pid !== null && web.state === "healthy" && firstWebPid !== undefined && web.pid !== firstWebPid);


  /* Resolves to the server's answer when it admitted the action, else null. */
  const act = useCallback(async (key: string, path: string, body?: unknown): Promise<ActionResponse | null> => {
    const place = key === "update" || key === "agent" ? "update" : key === "install-action" ? key : "header";
    const record = (outcome: ActionOutcome) => setOutcomes((value) => ({ ...value, [place]: outcome }));
    setPending((value) => new Set(value).add(key));
    setOutcomes({});
    /* The snapshot this action answers with is ordered from now: a stream
       state that arrives while it runs is newer and stays. Its outcome (the
       error, the restart it began) is the action's own and always shown. */
    const ticket = selfUpdateTicket();
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null) as ActionResponse | null;
      if (path === "/api/self-update/update" && body && typeof body === "object" && "key" in body
        && typeof body.key === "string" && (response.ok || payload?.code === "no-verified-update" || payload?.code === "busy-update")) {
        clearUpdateKey(body.key);
      }
      const latest = payload?.snapshot ?? payload;
      const measuringOnly = key === "update" && payload?.code === "no-verified-update"
        && latest?.managedUpdate?.state === "measuring";
      if (!response.ok && !measuringOnly) record({ error: actionError(response.status, payload) });
      else if (payload?.optionalCheckFailures?.length) record({ error: null, optionalCheckFailures: payload.optionalCheckFailures });
      const next = response.ok ? payload as Snapshot | null : payload?.snapshot;
      if (next && next.meta) feed.accept(next, ticket);
      return response.ok ? payload ?? {} : null;
    } catch {
      record({ error: { code: "offline" } });
      return null;
    } finally {
      setPending((value) => {
        const copy = new Set(value);
        copy.delete(key);
        return copy;
      });
    }
  }, [feed]);

  /* The question names what it applies: the action's own words, else the
     target it updates to. */
  const actionWords = () => confirming === "install-action" && s?.action?.button ? t(`selfUpdate.actionButton.${s.action.id}` as MessageKey) : null;
  const confirmTitle = () => {
    if (!s) return "";
    const action = actionWords();
    if (action) return t("selfUpdate.confirmApply.actionTitle", { action });
    if (confirming === "retry") return t("selfUpdate.confirmApply.retryTitle");
    const offered = offeredRevision(s);
    if (offered) return t("selfUpdate.confirmApply.title", { target: targetText(offered.short, offered.version || null) });
    return t("selfUpdate.confirmApply.nowTitle");
  };

  /* The retry's title stays short enough for the phone's one line; the
     target it retries is said in the body. */
  const confirmLead = () => confirming === "retry" && s?.update.targetShort
    ? t("selfUpdate.confirmApply.retryTarget", { target: targetText(s.update.targetShort, s.update.targetVersion) })
    : null;

  /* «Update now» closes the question; the Update card shows the progress. The
     install action has no progress: its own card, which draws its outcome,
     stays on screen instead. */
  const apply = () => {
    const action = confirming;
    setConfirming(null);
    /* The Update button the confirmation would hand focus back to is
       disabled while the update starts, so focus stays in this dialog. */
    requestAnimationFrame(() => {
      const panel = panelRef.current;
      panel?.querySelector(`[data-section="${action === "install-action" ? "install-action" : "update"}"]`)?.scrollIntoView({ block: "nearest" });
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    if (action === "install-action") void act("install-action", "/api/self-update/action");
    else if (action === "update") {
      const key = savedUpdateKey();
      void act("update", "/api/self-update/update", { key });
    }
    else if (action === "retry") void act("update", "/api/self-update/update", { key: newKey(), retry: true });
  };

  /* The answer lands after the confirmation scrolled to its card, and it adds
     lines under the button just pressed. Bring those lines into the scroller
     too, so the whole answer is on screen wherever the dialog scrolls: the
     card sits low in a single column (a phone, or a desktop window under two
     columns) and the scroller is short in a landscape window. */
  const updateOutcome = outcomes.update;
  const installOutcome = outcomes["install-action"];
  useEffect(() => { if (updateOutcome) showOutcome(panelRef.current, "update"); }, [updateOutcome]);
  useEffect(() => { if (installOutcome) showOutcome(panelRef.current, "install-action"); }, [installOutcome]);
  /* The new-version banner lands above the install card when the relaunched
     Viewer answers, and moves the card (which then holds only its answer, the
     action having gone with the relaunch). The answer stays whole in the
     scroller beside the banner. */
  useEffect(() => { if (replaced) showOutcome(panelRef.current, "install-action"); }, [replaced]);

  const actions: ViewActions = {
    installAction: () => setConfirming("install-action"),
    /* The switch flips at once (audit B27) and stays pressable; one write is
       out at a time, and its answer (or a refusal's error) replaces the drawn
       value with the server's. */
    toggleAuto: () => {
      if (!s?.auto || autoOut.current) return;
      const enabled = !(autoDrawn ?? s.auto.enabled);
      autoOut.current = true;
      setAutoDrawn(enabled);
      void act("auto-write", "/api/self-update/auto", { enabled }).finally(() => { autoOut.current = false; setAutoDrawn(null); });
    },
    check: () => { void act("check", "/api/self-update/check"); },
    update: () => setConfirming("update"),
    retry: () => setConfirming("retry"),
    /* No confirmation here: the agent asks before every step that changes the
       running Delegatus. The server starts one agent per failed update and
       answers with it, so a second press opens the live one. A dialog closed
       while the answer was out leaves the person where they went. */
    updateAgent: () => {
      const updateId = s?.updateAgent?.updateId;
      if (!updateId) return;
      void act("agent", "/api/self-update/agent", { updateId }).then((answer) => {
        if (!answer?.conversationId || !openRef.current) return;
        onClose();
        navigateToFragment("#c=" + encodeURIComponent(answer.conversationId));
      });
    },
    restartWeb: () => {
      const pid = s?.processes.web.pid ?? null;
      void act("restart-web", "/api/self-update/restart", { role: "web" }).then((ok) => { if (ok) setWebRestart({ pid }); });
    },
    armHost: () => {
      setArmed(true);
      requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('[data-action="confirm-host"]')?.focus());
    },
    cancelHost: () => {
      setArmed(false);
      requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('[data-action="arm-host"]')?.focus());
    },
    confirmHost: () => {
      setArmed(false);
      void act("restart-runtime-host", "/api/self-update/restart", { role: "runtime-host", confirm: true });
    },
    toggleLog: (id) => setOpenLogs((value) => {
      const copy = new Set(value);
      if (copy.has(id)) copy.delete(id); else copy.add(id);
      return copy;
    }),
    reload: () => window.location.reload(),
  };

  const state: ViewState = {
    now,
    armed,
    openLogs,
    pending,
    error: outcomes.header?.error ?? null,
    optionalCheckFailures: outcomes.header?.optionalCheckFailures,
    updateOutcome: outcomes.update,
    installOutcome: outcomes["install-action"],
    waitingForWeb: webRestart !== null && (feed.offline || !web || web.pid === webRestart.pid),
    reloadTo: replaced ? (s?.serving.web?.short || s?.installed.short || null) : null,
  };

  /* Escape takes back an open or armed confirmation first, then closes. Tab
     stays inside the panel, or inside the confirmation over it, which owns
     Tab itself; focus returns to whatever opened it. */
  const escapeRef = useRef<() => void>(() => {});
  const confirmingRef = useRef(false);
  useEffect(() => {
    confirmingRef.current = confirming !== null;
    escapeRef.current = () => { if (confirming) setConfirming(null); else if (armed) setArmed(false); else onClose(); };
  });
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        escapeRef.current();
        return;
      }
      if (event.key !== "Tab" || confirmingRef.current) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"))
        .filter((element) => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      const active = document.activeElement;
      const inside = active instanceof Node && panel.contains(active);
      if (!inside || active === panel) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const title = t("selfUpdate.title");
  const body = s
    ? <SelfUpdateView snapshot={autoDrawn !== null && s.auto ? { ...s, auto: { ...s.auto, enabled: autoDrawn } } : s} live={feed.live} state={state} actions={actions} />
    : feed.failure !== null
      ? <p role="alert" data-self-update-failure="" className="m-0 rounded-[8px] bg-danger-soft px-2.5 py-2 text-ui text-danger [overflow-wrap:anywhere]">{t("selfUpdate.loadFailed")}</p>
      : <p className="m-0 text-ui text-muted">{t("selfUpdate.loading")}</p>;

  /* Portaled to the body: here only so it closes with this dialog. */
  const confirm = s && confirming
    ? <SelfUpdateConfirm snapshot={s} title={confirmTitle()} lead={confirmLead()} goLabel={actionWords()} onConfirm={apply} onCancel={() => setConfirming(null)} />
    : null;

  if (isMobile) {
    return (
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-self-update-dialog="" className={`fixed inset-0 ${Z.modal} flex flex-col bg-canvas outline-none`}>
        <header className="shrink-0 border-b border-border bg-raised pt-[env(safe-area-inset-top)]">
          <div className="flex h-[52px] items-center gap-1 pl-4 pr-1">
            <span className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{title}</span>
            <button type="button" aria-label={t("selfUpdate.close")} onClick={onClose} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-muted active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[calc(24px+env(safe-area-inset-bottom))] pt-4">{body}</div>
        {confirm}
      </div>
    );
  }

  return (
    <div className={`fixed inset-0 ${Z.modal} flex items-center justify-center bg-black/40 p-12`} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-self-update-dialog="" className="flex h-[calc(100vh-96px)] max-h-[960px] w-[1120px] max-w-full flex-col overflow-hidden rounded-[12px] border border-border bg-canvas shadow-2 outline-none">
        <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-raised px-4">
          <span className="min-w-0 flex-1 truncate text-title font-bold text-primary">{title}</span>
          <button type="button" aria-label={t("selfUpdate.close")} onClick={onClose} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-sunken hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-6">{body}</div>
        {confirm}
      </div>
    </div>
  );
}

/** Mounted once in the Viewer; opens from the menus. */
export function SelfUpdateHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_SELF_UPDATE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SELF_UPDATE_EVENT, onOpen);
  }, []);
  if (!open) return null;
  return <SelfUpdateDialog onClose={() => setOpen(false)} />;
}
