"use client";

/*
 * Prototype: the orchestrator and Legatus explainers on the setup guide's
 * Orchestrator step (docs/design/onboarding-explainers/README.md). The real
 * Viewer mounts first (the kanban evidence fixture, on a fresh install with
 * the guide open); this module then opens the Orchestrator step and puts the
 * player into it through portals, without changing a product file:
 *
 *   - Show A takes the place of the step's accent band contents (the old
 *     picture and its three lines are hidden by prototype.css);
 *   - Show B sits behind a closed «How Legatus works» disclosure inside the
 *     Legatus switch's frame.
 *
 * Query: ?scenario=orchestrator-first [&xstage=film|theme]
 *        [&xshow=a|b] [&xslide=n] [&xauto=0]
 * `xstage=theme` draws question 1's second option, the stage following the
 * page's theme, and prints that option on the band's top border, so its
 * frames cannot pass for the design (prototype only); `xshow=b` opens the
 * disclosure; `xslide` shows that slide paused; `xauto=0` keeps Show A from
 * playing by itself.
 */

import "@/components/kanban/issue1695Evidence.fixture";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { ChevronDown, ChevronUp } from "lucide-react";

import type { Locale } from "@/lib/i18n";

import { roleAvatarDarkCss } from "@/components/brand/roleAvatarDarkCss";

import { Player, type PlayerApi } from "./player";
import { words, type Show } from "./strings";

/* The root layout emits the dark role drawings (src/app/layout.tsx); the board fixture does not, so this page does. */
document.head.append(Object.assign(document.createElement("style"), { textContent: roleAvatarDarkCss() }));

/* The board fixture answers the Legatus switch only for its installer-guide scene; the step here reads and
   writes it the same way, so the row shows Off and can be switched (the shape of GET/PUT /api/operator/settings). */
let legatusSetting: { enabled: boolean; changedAt: string; changedBy: { kind: "operator" } } | null = null;
const boardFetch = window.fetch;
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (url.pathname !== "/api/operator/settings") return boardFetch(input, init);
  if ((init?.method ?? "GET") === "PUT") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { legatusEnabled?: unknown };
    if (typeof body.legatusEnabled === "boolean") legatusSetting = { enabled: body.legatusEnabled, changedAt: new Date().toISOString(), changedBy: { kind: "operator" } };
  }
  return Response.json({ ok: true, locale: null, timeZone: null, legatus: legatusSetting });
}) as typeof window.fetch;

const params = new URLSearchParams(location.search);
const FILM = params.get("xstage") !== "theme";
const SHOW: Show = params.get("xshow") === "b" ? "b" : "a";
const SLIDE = Number(params.get("xslide") ?? "0") || 0;
const AUTO = params.get("xauto") !== "0" && !SLIDE;

function lang(): Locale {
  try { return localStorage.getItem("llv_lang") === "uk" ? "uk" : "en"; } catch { return "en"; }
}

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

declare global {
  interface Window { xp?: { a?: PlayerApi; b?: PlayerApi; openB: () => void } }
}

function QuestionNote({ locale }: { locale: Locale }) {
  return <p data-xp-question-note="" className="text-label font-semibold leading-[14px] text-muted">{words(locale).w("question1")}</p>;
}

function Explainers({ band, legatus }: { band: HTMLElement; legatus: HTMLElement }) {
  const locale = lang();
  const motion = !reducedMotion();
  const L = words(locale);
  const [open, setOpen] = useState(SHOW === "b");
  const registerA = useCallback((api: PlayerApi) => { window.xp = { ...window.xp, a: api, openB: window.xp?.openB ?? (() => {}) }; }, []);
  const registerB = useCallback((api: PlayerApi) => { window.xp = { ...window.xp, b: api, openB: window.xp?.openB ?? (() => {}) }; }, []);
  useEffect(() => {
    window.xp = { ...window.xp, openB: () => setOpen(true) };
    document.body.dataset.xpReady = "";
  }, []);
  return (
    <>
      {createPortal(
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {FILM ? null : <QuestionNote locale={locale} />}
          <Player show="a" lang={locale} motion={motion} film={FILM} autoplay={AUTO && SHOW === "a" ? "view" : "off"} initialSlide={SHOW === "a" && SLIDE ? SLIDE : 1} register={registerA} />
        </div>,
        band,
      )}
      {createPortal(
        <div className="flex flex-col gap-2 border-t border-border py-2">
          <button
            type="button"
            data-xp-disclosure=""
            aria-expanded={open}
            aria-controls="xp-legatus-show"
            onClick={() => setOpen((value) => !value)}
            className="flex min-h-8 items-center gap-1.5 self-start rounded-control text-ui font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 pointer-coarse:min-h-11"
          >
            {open ? <ChevronUp aria-hidden className="h-4 w-4" /> : <ChevronDown aria-hidden className="h-4 w-4" />}
            {L.w("b.open")}
          </button>
          {open ? (
            <div id="xp-legatus-show" className="pb-1">
              <Player show="b" lang={locale} motion={motion} film={FILM} autoplay={SHOW === "b" && SLIDE ? "off" : "now"} initialSlide={SHOW === "b" && SLIDE ? SLIDE : 1} register={registerB} />
            </div>
          ) : null}
        </div>,
        legatus,
      )}
    </>
  );
}

/* Opens the guide's Orchestrator step once the Viewer has drawn, then mounts the explainers into it. */
const host = document.createElement("div");
host.id = "xp-root";
document.body.append(host);
/* The guide opens the way the menu opens it, on its Orchestrator step; asked again until the step is drawn. */
const ask = setInterval(() => {
  if (document.querySelector("[data-onboarding-orchestrator]")) { clearInterval(ask); return; }
  if (document.querySelector("[data-kanban-board], [data-mobile-shell], main")) {
    window.dispatchEvent(new CustomEvent("llv:open-onboarding", { detail: { mode: "guide", step: "orchestrator" } }));
  }
}, 500);
/* The step can be drawn again (the guide re-renders as its reads answer): the hosts are re-attached to the
   step that is on screen, and the same React root renders into them, so the players keep their state. */
const root = createRoot(host);
let attached: { band: HTMLElement; legatus: HTMLElement } | null = null;
const watch = new MutationObserver(() => {
  const step = document.querySelector<HTMLElement>("[data-onboarding-orchestrator]");
  const legatusFrame = step?.querySelector<HTMLElement>("[data-onboarding-legatus]");
  if (!step || !legatusFrame) return;
  const band = step.firstElementChild as HTMLElement;
  if (attached && band.contains(attached.band) && legatusFrame.contains(attached.legatus)) return;
  const bandHost = attached?.band ?? Object.assign(document.createElement("div"), { className: "flex min-w-0 flex-1" });
  bandHost.dataset.xpHost = "a";
  band.dataset.xpBand = "";
  band.append(bandHost);
  const legatusHost = attached?.legatus ?? document.createElement("div");
  legatusHost.dataset.xpHost = "b";
  legatusFrame.append(legatusHost);
  if (!attached) root.render(<Explainers band={bandHost} legatus={legatusHost} />);
  attached = { band: bandHost, legatus: legatusHost };
});
watch.observe(document.body, { childList: true, subtree: true });
