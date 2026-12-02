"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { memoryBlocked, memoryTone, money, monthName, monthResets, type MemoryTone, type MemoryView } from "@/components/headerMenu/headerMenuModel";
import { onServiceSettled, openKeys } from "@/components/keys/openKeys";
import { SwitchRow } from "@/components/settings/settingsRows";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import { KEY_PROVIDER_NAME } from "@/lib/keys/shared";
import type { MemoryTurnReason } from "@/lib/memory/viewTypes";

/* Shared memory as a row of the header's menu
   (docs/design/header-menu.md): the row says its state as a word beside a
   coloured dot, and one step in is a page with the per-project switch, what
   blocks memory and how to lift that, and the month in three numbers with the
   rest behind Details. Any usable key or sign-in serves memory; only when
   there is none does one quiet line name the choices, with the way to «Keys»
   (docs/design/keys-settings.md §4). Everything is read from and written to
   the product's own `/api/memory/settings`. */

export type MemorySize = "menu" | "sheet";

interface Reading {
  /** The project the switch belongs to; none on the overview, which has no memory row. */
  project: string | null;
  memory: MemoryView | null;
  memoryError: "read" | "save" | null;
  busy: boolean;
  setEnabled: (enabled: boolean) => void;
}

const MemoryReading = createContext<Reading | null>(null);

/** One reading for every row and page of an open menu, refreshed while it is open. */
export function MemoryReadingProvider({ project, children }: { project: string | null; children: ReactNode }) {
  const [memory, setMemory] = useState<(MemoryView & { project: string }) | null>(null);
  const [memoryError, setMemoryError] = useState<"read" | "save" | null>(null);
  const [busy, setBusy] = useState(false);
  /* A read that started before a write, or before the project changed, never lands over what came after it. */
  const revision = useRef(0);
  const writing = useRef(false);
  /* Reads on their way, and whether a write kept one from landing: a provider chosen under «Keys» meanwhile is read once the write settles. */
  const reading = useRef(0);
  const missed = useRef(false);
  const reread = useRef<(keepSave: boolean) => void>(() => {});
  useEffect(() => {
    const abort = new AbortController();
    writing.current = false;
    missed.current = false;
    const readMemory = async (keepSave = false) => {
      if (!project) return;
      if (writing.current) { missed.current = true; return; }
      const current = ++revision.current;
      reading.current++;
      try {
        const response = await fetch(`/api/memory/settings?project=${encodeURIComponent(project)}`, { signal: abort.signal, cache: "no-store" });
        if (!response.ok) throw Error();
        const value = await response.json() as MemoryView;
        /* The read after a refused write keeps the refusal on the switch. */
        if (current === revision.current && !abort.signal.aborted) { setMemory({ ...value, project }); setMemoryError((error) => keepSave && error === "save" ? error : null); }
      } catch { if (current === revision.current && !abort.signal.aborted) setMemoryError("read"); }
      finally { reading.current--; }
    };
    reread.current = (keepSave) => { void readMemory(keepSave); };
    /* A key saved in «Keys» lifts memory's «no key» at once; a provider chosen there names the one now serving memory. */
    const refresh = () => { void readMemory(); };
    refresh();
    window.addEventListener("delegatus:provider-key-changed", refresh);
    const offService = onServiceSettled("memory", refresh);
    const timer = setInterval(refresh, 15_000);
    return () => { revision.current++; abort.abort(); clearInterval(timer); offService(); window.removeEventListener("delegatus:provider-key-changed", refresh); };
  }, [project]);
  const setEnabled = useCallback(async (enabled: boolean) => {
    if (!project || writing.current) return;
    writing.current = true;
    /* The write drops a read already on its way, which may name a provider chosen since. */
    if (reading.current > 0) missed.current = true;
    const current = ++revision.current;
    /* The switch flips at once (audit B19); a refusal flips it back and the row says so. */
    let before: (MemoryView & { project: string }) | null = null;
    setMemory((held) => { before = held; return held && held.project === project ? { ...held, enabled } : held; });
    setBusy(true); setMemoryError(null);
    let refused = false;
    try {
      const response = await fetch("/api/memory/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, enabled }) });
      if (!response.ok) throw Error();
      const value = await response.json() as MemoryView;
      if (current === revision.current) setMemory({ ...value, project });
    } catch { refused = true; if (current === revision.current) { setMemory(before); setMemoryError("save"); } }
    finally {
      writing.current = false; setBusy(false);
      if (missed.current && current === revision.current) { missed.current = false; reread.current(refused); }
    }
  }, [project]);
  const value: Reading = {
    project,
    memory: memory && memory.project === project ? memory : null,
    memoryError,
    busy,
    setEnabled: (enabled) => void setEnabled(enabled),
  };
  return <MemoryReading.Provider value={value}>{children}</MemoryReading.Provider>;
}

export function useMemoryReading(): Reading {
  const reading = useContext(MemoryReading);
  if (!reading) throw new Error("useMemoryReading needs a MemoryReadingProvider");
  return reading;
}

/** The tone the rows show: a failed read is a state nobody can vouch for, even with an earlier reading in hand. */
function toneOf(reading: Reading): MemoryTone | "loading" {
  if (reading.memoryError === "read") return "unknown";
  if (!reading.memory) return "loading";
  return memoryTone(reading.memory);
}

const DOT: Record<MemoryTone | "loading", string> = {
  working: "bg-success", off: "bg-muted", noKey: "bg-warning", capped: "bg-warning", notOwner: "bg-warning", unknown: "bg-muted", loading: "bg-muted",
};
function Dot({ className }: { className: string }) {
  return <span aria-hidden className={`h-[7px] w-[7px] shrink-0 rounded-full ${className}`} />;
}
const STATE = "inline-flex min-w-0 items-center gap-[5px] whitespace-nowrap font-medium text-muted";

/** Memory's state in words beside its dot: in full on the memory row, in short ("memory: working") on the Settings row. */
export function MemoryStateWord({ short = false, size = "menu" }: { short?: boolean; size?: MemorySize }) {
  const { t, locale } = useLocale();
  const reading = useMemoryReading();
  const tone = toneOf(reading);
  const lang = locale === "uk" ? "uk" : "en";
  const full = tone === "loading" ? "…"
    : tone === "working" ? t("memoryState.working", { count: reading.memory?.counts?.delivered ?? 0 })
    : tone === "capped" ? t("memoryState.capped", { date: monthResets(reading.memory?.month, lang) })
    : t(`memoryState.${tone}`);
  const word = short ? t("memoryState.short", { state: tone === "loading" ? "…" : t(`memoryState.short.${tone}`) }) : full;
  return (
    <span data-memory-state={tone} className={`${STATE} ${size === "sheet" ? "text-label" : "text-[11px] leading-[14px]"}`}>
      <Dot className={DOT[tone]} />
      <span className="truncate">{word}</span>
    </span>
  );
}


/* The Settings window's rows: 20 px in from the window's edge, 16 on the sheet, the muted line at the rows' size. */
const PAD = { menu: "px-5", sheet: "px-4" } as const;
const LINE = { menu: "text-ui leading-snug", sheet: "text-label leading-snug" } as const;

/* What the page says about the last message. The other reasons are either
   said by the page's own state (off, nothing set up, the cap, another
   release), old news by now, or leave nothing to know or do (memory picked
   whose arrival is not known yet or never was), so they draw nothing. */
const LAST_TURN: Partial<Record<MemoryTurnReason, MessageKey>> = {
  delivered: "memory.last.delivered", noCandidates: "memory.last.noCandidates", noMatches: "memory.last.noMatches",
  late: "memory.last.late", timeout: "memory.last.timeout", candidateTimeout: "memory.last.candidateTimeout",
  failed: "memory.last.failed", cancelled: "memory.last.cancelled", invalidTurn: "memory.last.invalidTurn",
  unprovenOrigin: "memory.last.unprovenOrigin", ledgerPending: "memory.last.ledgerPending", memorySource: "memory.last.memorySource",
};

/** The switch's line names who the next message goes to; before that is known, only what memory does. */
function explains(t: TFunction, provider: MemoryView["provider"]): string {
  if (provider === "chatgpt-plan") return t("memoryPage.plan.explains");
  return provider ? t("memoryPage.explains", { provider: KEY_PROVIDER_NAME[provider] }) : t("openaiServices.what.memory");
}

const LINK = {
  menu: "min-h-6 self-start font-semibold text-primary underline underline-offset-2 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  sheet: "min-h-11 self-start text-body font-semibold text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
} as const;

/** One step in from the memory row. */
export function MemoryPanel({ size = "menu" }: { size?: MemorySize }) {
  const { t, locale } = useLocale();
  const lang = locale === "uk" ? "uk" : "en";
  const reading = useMemoryReading();
  const { memory, memoryError, setEnabled } = reading;
  const [details, setDetails] = useState(false);
  /* The switch keeps the last setting read; what blocks it and the month are not vouched for after a failed read. */
  const readFailed = memoryError === "read";
  const tone = readFailed ? "unknown" : memoryTone(memory);
  const blocked = memoryBlocked(tone);
  const staging = Boolean(memory?.staging);
  const reason = tone === "capped" ? t("memoryPage.reason.capped", { cap: money(memory?.capUsd ?? 0), date: monthResets(memory?.month, lang) })
    : tone === "notOwner" ? t("memoryPage.reason.notOwner")
    : tone === "unknown" && (memory || readFailed) ? t("memoryPage.reason.unknown") : null;
  const lastTurn = tone === "working" && memory?.lastTurn ? LAST_TURN[memory.lastTurn] : undefined;
  const counts = memory?.counts;
  /* While memory is blocked, a month of zeros says nothing. */
  const numbers = tone !== "unknown" && counts && memory?.spentUsd !== undefined && memory.capUsd !== undefined
    && !(blocked && counts.decisions === 0 && counts.delivered === 0);
  const sheet = size === "sheet";
  const detailsToggle = (
    <button type="button" data-memory-details="" aria-expanded={details} onClick={() => setDetails((open) => !open)}
      className={`font-semibold text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${sheet ? "min-h-11 self-start text-body" : "inline text-ui"}`}>
      {t("memoryPage.details")}
    </button>
  );
  return (
    <div data-memory-page="" data-memory-tone={tone} className={`flex flex-col font-normal ${sheet ? "gap-2.5 pb-4" : "gap-1.5 pb-1.5"}`}>
      <SwitchRow
        label={t("memoryPage.forProject")}
        hint={memoryError === "save" ? <span role="status" className="text-danger">{t("memory.save.failed")}</span>
          : blocked ? undefined : <span role="status">{explains(t, memory?.provider)}</span>}
        enabled={Boolean(memory?.enabled)}
        disabled={!memory}
        blocked={Boolean(memory?.enabled) && blocked}
        attrs={{ "data-memory-setting": "" }}
        switchAttrs={{ "data-memory-switch": "" }}
        onToggle={() => { if (memory) setEnabled(!memory.enabled); }}
      />
      {lastTurn ? (
        <p role="status" data-memory-status data-memory-setting data-settings-unit="" className={`${PAD[size]} ${LINE[size]} text-muted`}>
          <span data-memory-last-turn>{t(lastTurn)}</span>
        </p>
      ) : null}
      {tone === "noKey" ? (
        <div role="status" data-memory-reason="noKey" data-settings-unit="" className={`flex flex-col ${PAD[size]} ${LINE[size]} text-secondary`}>
          <span>{t(staging ? "memoryPage.reason.noKeyStaging" : "memoryPage.reason.noKey")}</span>
          {staging ? null : <button type="button" data-memory-enter-key="" className={LINK[size]} onClick={() => openKeys()}>{t("keys.open")}</button>}
        </div>
      ) : null}
      {reason ? (
        <div data-settings-unit="" className={PAD[size]}>
          <div role={readFailed ? "alert" : "status"} data-memory-reason={tone} className={`rounded-[8px] bg-warning-soft ${sheet ? "px-3 py-2.5 text-body" : "px-2 py-1.5 text-body"} leading-snug text-primary`}>
            {reason}
          </div>
        </div>
      ) : null}
      {numbers ? (
        <div className={`flex flex-col ${sheet ? "gap-2" : "gap-1"} ${PAD[size]}`}>
          <div data-memory-numbers="" data-settings-unit="" className="grid grid-cols-3 gap-1">
            {([[counts.delivered, t("memoryPage.added")], [counts.decisions, t("memoryPage.checked")], [money(memory.spentUsd!), t("memoryPage.spentOf", { cap: money(memory.capUsd!) })]] as const).map(([value, label]) => (
              <div key={label} className={`min-w-0 rounded-[7px] bg-sunken ${sheet ? "px-2.5 py-2" : "px-1.5 py-1"}`}>
                <b className={`block whitespace-nowrap font-bold tabular-nums text-primary ${sheet ? "text-[20px] leading-6" : "text-[15px] leading-[18px]"}`}>{value}</b>
                <span className={`block text-muted ${sheet ? "text-label leading-4" : "text-ui leading-4"}`}>{label}</span>
              </div>
            ))}
          </div>
          {/* In the menu, Details ends the scope's own line: a refused key under a counted month still fits 360 px. */}
          <span data-memory-scope="" data-settings-unit="" className={`${LINE[size]} text-muted`}>
            {t("memoryPage.scope", { month: monthName(memory.month, lang) })}
            {sheet ? null : <>{" "}{detailsToggle}</>}
          </span>
          {sheet ? detailsToggle : null}
          {details ? (
            <dl data-memory-table="" data-settings-unit="" className={`m-0 grid grid-cols-[1fr_auto_1fr_auto] tabular-nums text-muted ${sheet ? "gap-x-3 gap-y-1.5 text-label" : "gap-x-1.5 gap-y-0.5 text-ui leading-4"}`}>
              {([["memoryPage.picked", counts.prepared], ["memoryPage.noCandidates", counts.noCandidates], ["memoryPage.noMatches", counts.noMatches], ["memoryPage.skipped", counts.skipped], ["memoryPage.failed", counts.failed]] as const).map(([name, value]) => (
                <div key={name} className="contents"><dt className="whitespace-nowrap">{t(name)}</dt><dd className="m-0 mr-1.5 text-right font-semibold text-primary">{value}</dd></div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
