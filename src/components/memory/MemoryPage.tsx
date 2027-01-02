"use client";

import { useOwnerReadsWithheld } from "@/components/team/teamClient";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { memoryBlocked, memoryTone, money, monthName, monthResets, type MemoryTone, type MemoryView } from "@/components/headerMenu/headerMenuModel";
import { onServiceSettled, openKeys } from "@/components/keys/openKeys";
import { MEMORY_SOURCE_SEEN_EVENT, type MemorySourceSeen } from "@/components/memory/MemorySourceRow";
import { SwitchRow } from "@/components/settings/settingsRows";
import { useLocale } from "@/lib/i18n";

/* Shared memory as a row of the header's menu
   (docs/design/header-menu.md): the row says its state as a word beside a
   coloured dot, and one step in is a page with the per-project switch, what
   blocks memory and how to lift that, and the month in three numbers with the
   rest behind Details. A missing OpenRouter key opens «Keys» on that key
   (docs/design/keys-settings.md §4). Everything is read from and written to
   the product's own `/api/memory/settings`. */

export type MemorySize = "menu" | "sheet";

interface Reading {
  /** The project the switch belongs to; none on the overview, which has no memory row. */
  project: string | null;
  memory: MemoryView | null;
  memoryError: "read" | "save" | null;
  /** The installation's own memory pauses picking, by the newest word of this reading or of the source's row; null while neither has said. */
  paused: boolean | null;
  busy: boolean;
  setEnabled: (enabled: boolean) => void;
}

const MemoryReading = createContext<Reading | null>(null);

/** One reading for every row and page of an open menu, refreshed while it is open. */
export function MemoryReadingProvider({ project: requested, children }: { project: string | null; children: ReactNode }) {
  const project = useOwnerReadsWithheld() ? null : requested;
  const [memory, setMemory] = useState<(MemoryView & { project: string }) | null>(null);
  const [memoryError, setMemoryError] = useState<"read" | "save" | null>(null);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState<boolean | null>(null);
  /* The same answer for the callbacks, and how many times the source's row has spoken: a settings answer asked for before its last word is older than it. */
  const source = useRef<{ paused: boolean | null; seen: number }>({ paused: null, seen: 0 });
  const learnPause = useCallback((next: boolean | null) => { source.current.paused = next; setPaused(next); }, []);
  /* An answer without reasons (an unavailable reading) says nothing of the source. */
  const learnFrom = useCallback((view: MemoryView, seen: number) => {
    if (view.reasons && source.current.seen === seen) learnPause(view.reasons.includes("memorySource"));
  }, [learnPause]);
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
      const seen = source.current.seen;
      reading.current++;
      try {
        const response = await fetch(`/api/memory/settings?project=${encodeURIComponent(project)}`, { signal: abort.signal, cache: "no-store" });
        if (!response.ok) throw Error();
        const value = await response.json() as MemoryView;
        /* The read after a refused write keeps the refusal on the switch. */
        if (current === revision.current && !abort.signal.aborted) { setMemory({ ...value, project }); learnFrom(value, seen); setMemoryError((error) => keepSave && error === "save" ? error : null); }
      } catch { if (current === revision.current && !abort.signal.aborted) setMemoryError("read"); }
      finally { reading.current--; }
    };
    reread.current = (keepSave) => { void readMemory(keepSave); };
    /* A key saved in «Keys» lifts memory's «no key» at once; a provider chosen there names the one now serving memory. */
    const refresh = () => { void readMemory(); };
    /* The installation's own memory, seen by its row on this page: the pause shows at once, and the rest is read again when it changed. */
    const seeSource = (event: Event) => {
      const next = (event as CustomEvent<MemorySourceSeen>).detail.paused;
      const changed = next !== source.current.paused;
      source.current.seen++;
      learnPause(next);
      if (changed && next !== null) refresh();
    };
    refresh();
    window.addEventListener("delegatus:provider-key-changed", refresh);
    window.addEventListener(MEMORY_SOURCE_SEEN_EVENT, seeSource);
    const offService = onServiceSettled("memory", refresh);
    const timer = setInterval(refresh, 15_000);
    return () => { revision.current++; abort.abort(); clearInterval(timer); offService(); window.removeEventListener("delegatus:provider-key-changed", refresh); window.removeEventListener(MEMORY_SOURCE_SEEN_EVENT, seeSource); };
  }, [project, learnFrom, learnPause]);
  const setEnabled = useCallback(async (enabled: boolean) => {
    if (!project || writing.current) return;
    writing.current = true;
    /* The write drops a read already on its way, which may name a provider chosen since. */
    if (reading.current > 0) missed.current = true;
    const current = ++revision.current;
    const seen = source.current.seen;
    /* The switch flips at once (audit B19); a refusal flips it back and the row says so. */
    let before: (MemoryView & { project: string }) | null = null;
    setMemory((held) => { before = held; return held && held.project === project ? { ...held, enabled } : held; });
    setBusy(true); setMemoryError(null);
    let refused = false;
    try {
      const response = await fetch("/api/memory/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, enabled }) });
      if (!response.ok) throw Error();
      const value = await response.json() as MemoryView;
      if (current === revision.current) { setMemory({ ...value, project }); learnFrom(value, seen); }
    } catch { refused = true; if (current === revision.current) { setMemory(before); setMemoryError("save"); } }
    finally {
      writing.current = false; setBusy(false);
      if (missed.current && current === revision.current) { missed.current = false; reread.current(refused); }
    }
  }, [project, learnFrom]);
  const value: Reading = {
    project,
    memory: memory && memory.project === project ? memory : null,
    memoryError,
    paused,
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

/** The tone the rows and the page show. A pause the source confirmed holds whatever the settings read answered; otherwise
    a failed read is a state nobody can vouch for, even with an earlier reading in hand. */
function toneOf(reading: Reading): MemoryTone | "loading" {
  if (reading.paused) return "paused";
  if (reading.memoryError === "read") return "unknown";
  if (!reading.memory) return "loading";
  return memoryTone(reading.memory);
}

const DOT: Record<MemoryTone | "loading", string> = {
  working: "bg-success", off: "bg-muted", paused: "bg-warning", noKey: "bg-warning", capped: "bg-warning", notOwner: "bg-warning", unknown: "bg-muted", loading: "bg-muted",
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


const ACT = {
  menu: "h-7 rounded-[7px] border border-border bg-card px-2.5 text-[11.5px] font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  sheet: "min-h-11 rounded-[8px] border border-border bg-card px-3.5 text-body font-semibold text-primary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
} as const;
/* The Settings window's rows: 20 px in from the window's edge, 16 on the sheet, the muted line at the rows' size. */
const PAD = { menu: "px-5", sheet: "px-4" } as const;
const LINE = { menu: "text-ui leading-snug", sheet: "text-label leading-snug" } as const;

/** One step in from the memory row. */
export function MemoryPanel({ size = "menu" }: { size?: MemorySize }) {
  const { t, locale } = useLocale();
  const lang = locale === "uk" ? "uk" : "en";
  const reading = useMemoryReading();
  const { memory, memoryError, setEnabled } = reading;
  const [details, setDetails] = useState(false);
  /* The switch keeps the last setting read; what blocks it and the month are not vouched for after a failed read. */
  const readFailed = memoryError === "read";
  const tone = toneOf(reading);
  const blocked = tone !== "loading" && memoryBlocked(tone);
  const staging = Boolean(memory?.staging);
  const reason = tone === "noKey" ? t(staging ? "memoryPage.reason.noKeyStaging" : "memoryPage.reason.noKey")
    : tone === "capped" ? t("memoryPage.reason.capped", { cap: money(memory?.capUsd ?? 0), date: monthResets(memory?.month, lang) })
    : tone === "notOwner" ? t("memoryPage.reason.notOwner")
    : tone === "unknown" ? t("memoryPage.reason.unknown") : null;
  /* While picking is paused the hint has said why a message goes without memory; once it is back, that pause is old news. */
  const lastTurn = !readFailed && tone !== "paused" && memory?.lastTurn !== "memorySource" ? memory?.lastTurn : null;
  const counts = memory?.counts;
  /* While memory is blocked, a month of zeros says nothing. */
  const numbers = !readFailed && tone !== "unknown" && counts && memory?.spentUsd !== undefined && memory.capUsd !== undefined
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
          : tone === "paused" ? <span role="status" data-memory-paused="">{t("memoryPage.paused")}</span>
          : tone === "loading" ? <span role="status">{t("common.loading")}</span>
          /* Only a confirmed reading says who picks memories. */
          : tone !== "working" && tone !== "off" ? undefined : <span role="status">{t(memory?.provider === "openai" ? "memoryPage.openai.explains" : "memoryPage.explains")}</span>}
        enabled={Boolean(memory?.enabled)}
        disabled={!memory}
        blocked={Boolean(memory?.enabled) && blocked}
        attrs={{ "data-memory-setting": "" }}
        switchAttrs={{ "data-memory-switch": "" }}
        onToggle={() => { if (memory) setEnabled(!memory.enabled); }}
      />
      {lastTurn ? (
        <p role="status" data-memory-status data-memory-setting data-settings-unit="" className={`${PAD[size]} ${LINE[size]} text-muted`}>
          <span data-memory-last-turn>{t(`memory.last.${lastTurn}`)}</span>
        </p>
      ) : null}
      {reason ? (
        <div data-settings-unit="" className={PAD[size]}>
          <div role={readFailed ? "alert" : "status"} data-memory-reason={tone} className={`flex flex-col items-start gap-1.5 rounded-[8px] bg-warning-soft ${sheet ? "px-3 py-2.5 text-body" : "px-2 py-1.5 text-body"} leading-snug text-primary`}>
            <span>{reason}</span>
            {tone === "noKey" && !staging ? <button type="button" data-memory-enter-key="" className={ACT[size]} onClick={() => openKeys(memory?.provider ?? "openrouter")}>{t("keys.open")}</button> : null}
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
