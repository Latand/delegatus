import { bootEn, bootUk } from "./boot";
import type { Dictionary, Locale } from "./core";

/*
 * The browser's copy of `dictionaries.ts`: each language is a file of its own,
 * downloaded when it is the one on screen. Until then only the boot texts are
 * here, and the page draws nothing else (`useLanguage` in `index.ts`).
 */
export const DICTS: Record<Locale, Dictionary> = { en: bootEn, uk: bootUk };

const FILES: Record<Locale, () => Promise<Dictionary>> = {
  en: () => import("./en").then((file) => file.en),
  uk: () => import("./uk").then((file) => file.uk),
};
const arrived = new Set<Locale>();
const downloads = new Map<Locale, Promise<void>>();

export function dictionaryReady(locale: Locale): boolean {
  return arrived.has(locale);
}

export function loadDictionary(locale: Locale): Promise<void> {
  const running = downloads.get(locale);
  if (running) return running;
  const download = FILES[locale]().then((dictionary) => {
    DICTS[locale] = dictionary;
    arrived.add(locale);
  });
  downloads.set(locale, download);
  /* A failed download is forgotten, so the next call asks for the file again. */
  download.catch(() => { downloads.delete(locale); });
  return download;
}
