"use client";

import { useCallback, useSyncExternalStore } from "react";

import { dictionaryReady, loadDictionary } from "@/lib/i18n/dictionaries";

import { translate, type Locale, type TFunction } from "./core";

export { hasMessage, translate } from "./core";
export type { Locale, PluralForms, Message, Dictionary, MessageKey, TFunction } from "./core";
const STORAGE_KEY = "llv_lang";

/** The language this browser keeps, or null when it keeps none. */
function storedLocale(): Locale | null {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "uk") return saved;
  } catch {
    /* private mode / disabled storage */
  }
  return null;
}

function detectLocale(): Locale {
  if (typeof window === "undefined") return "en";
  const saved = storedLocale();
  if (saved) return saved;
  const nav = typeof navigator !== "undefined" ? navigator.language ?? "" : "";
  return nav.toLowerCase().startsWith("uk") ? "uk" : "en";
}

let current: Locale = "en";
let hydrated = false;
/* The language asked for whose file has not arrived; `failure` is set once its
   download failed. The page keeps showing `current` meanwhile. */
type LanguageWait = { locale: Locale; failure: unknown } | null;
let awaited: LanguageWait = null;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

function ensureHydrated() {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  current = detectLocale();
  if (typeof document !== "undefined") document.documentElement.lang = current;
  if (!dictionaryReady(current)) fetchLanguage(current);
}

function show(next: Locale) {
  current = next;
  if (typeof document !== "undefined") document.documentElement.lang = next;
  notify();
}

function fetchLanguage(locale: Locale) {
  const wait: NonNullable<typeof awaited> = { locale, failure: null };
  awaited = wait;
  /* A later choice replaces this wait, and its file then changes nothing. */
  loadDictionary(locale).then(
    () => { if (awaited === wait) { awaited = null; show(locale); } },
    (failure: unknown) => { if (awaited === wait) { awaited = { locale, failure: failure ?? new Error("no dictionary") }; notify(); } },
  );
}

export function getLocale(): Locale {
  ensureHydrated();
  return current;
}

/** Show `next` in this browser and keep it as the boot cache. Tells nobody:
    fixtures and tests call it to render a language, and only the operator's
    own choice, {@link chooseLocale}, reaches the server. */
export function setLocale(next: Locale) {
  hydrated = true;
  if (next === (awaited?.locale ?? current)) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore storage failures — the choice still applies for this session */
  }
  /* The old language stays on screen until the new one is here in full. */
  if (!dictionaryReady(next)) {
    fetchLanguage(next);
    notify();
    return;
  }
  awaited = null;
  show(next);
}

export type LanguageState =
  /** Whether the page has a language to draw in, and the failed download of the one asked for. */
  | { ready: boolean; failure: null }
  | { ready: boolean; failure: { cause: unknown; retry: () => void } };

const READY: LanguageState = { ready: true, failure: null };
const WAITING: LanguageState = { ready: false, failure: null };
let failed: { wait: LanguageWait; state: LanguageState } | null = null;

function languageState(): LanguageState {
  ensureHydrated();
  const ready = dictionaryReady(current);
  const wait = awaited;
  if (!wait?.failure) return ready ? READY : WAITING;
  if (failed?.wait !== wait) {
    failed = { wait, state: { ready, failure: { cause: wait.failure, retry: () => { fetchLanguage(wait.locale); notify(); } } } };
  }
  return failed.state;
}

/** The language's own download. Until `ready`, only the boot texts exist
    (`boot.ts`), so a page mounts its text under this. The server render and
    hydration always answer "not ready": neither knows the reader's language. */
export function useLanguage(): LanguageState {
  return useSyncExternalStore(subscribe, languageState, () => WAITING);
}

/* The file is asked for as the script starts, ahead of the first render. */
if (typeof window !== "undefined" && !dictionaryReady("en") && !dictionaryReady("uk")) ensureHydrated();

/**
 * The operator's choice from the language toggle. Besides this browser it is
 * written to the server (docs/design/orchestrator-reports.md §4.2), because
 * agents write reports and board task text in the interface language and the
 * server is the only place they can read it from.
 */
export function chooseLocale(next: Locale) {
  setLocale(next);
  void writeOperatorSettings({ locale: next, source: "chosen", ...clientTimeZone() });
}

const OPERATOR_SETTINGS_URL = "/api/operator/settings";

export function clientTimeZone(): { timeZone?: string } {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone ? { timeZone: zone } : {};
  } catch {
    return {};
  }
}

async function writeOperatorSettings(body: Record<string, unknown>): Promise<void> {
  if (typeof fetch !== "function") return;
  try {
    const response = await fetch(OPERATOR_SETTINGS_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    /* Read the answer to its end: Chrome keeps a request whose body nobody
       reads open for the life of the page. */
    await response.text();
  } catch {
    /* The next toggle, or the next page load, writes it again. */
  }
}

let operatorLocaleSynced = false;

/** Forget this page's language state, as a fresh page load would. */
export function resetLocaleForTests(): void {
  operatorLocaleSynced = false;
  hydrated = false;
  awaited = null;
  current = "en";
}

/**
 * Once per page load, after the app has mounted: adopt the server's language
 * when it differs from what this browser shows and another device chose it,
 * or, when the server has none yet, report what this browser shows as
 * `detected`. A language the server only detected never replaces one this
 * browser keeps: until the server learned the language, the toggle was the
 * only writer of storage, so a kept language is the operator's own choice and
 * is written back as `chosen`. The time zone is reported either way. Storage
 * stays the boot cache, so the first paint never waits on this.
 */
export async function syncOperatorLocale(): Promise<void> {
  if (operatorLocaleSynced || typeof window === "undefined" || typeof fetch !== "function") return;
  operatorLocaleSynced = true;
  const shown = getLocale();
  let server: Locale | null = null;
  let serverDetected = false;
  let serverTimeZone: string | null = null;
  try {
    const response = await fetch(OPERATOR_SETTINGS_URL, { cache: "no-store" });
    if (!response.ok) return;
    const body = await response.json() as { locale?: { value?: unknown; source?: unknown } | null; timeZone?: { value?: unknown } | null };
    const value = body.locale?.value;
    server = value === "en" || value === "uk" ? value : null;
    serverDetected = body.locale?.source === "detected";
    serverTimeZone = typeof body.timeZone?.value === "string" ? body.timeZone.value : null;
  } catch {
    return;
  }
  const zone = clientTimeZone();
  const zoneChanged = zone.timeZone !== undefined && zone.timeZone !== serverTimeZone;
  const kept = storedLocale();
  if (server && serverDetected && kept) {
    await writeOperatorSettings({ locale: kept, source: "chosen", ...zone });
    return;
  }
  if (server && server !== shown && !serverDetected) setLocale(server);
  if (!server) {
    await writeOperatorSettings({ locale: shown, source: "detected", ...zone });
  } else if (zoneChanged) {
    await writeOperatorSettings(zone);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reactive locale + translator. Components re-render when the locale flips. */
export function useLocale(): { locale: Locale; t: TFunction; setLocale: (l: Locale) => void; chooseLocale: (l: Locale) => void } {
  const locale = useSyncExternalStore(subscribe, getLocale, () => "en" as Locale);
  /* One function per locale: a component that lists `t` among a memo's inputs rebuilds only when the language
     changes, never on every render. */
  const t = useCallback<TFunction>((key, params) => translate(locale, key, params), [locale]);
  return { locale, t, setLocale, chooseLocale };
}
