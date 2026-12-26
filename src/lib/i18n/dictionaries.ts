import type { Dictionary, Locale } from "./core";
import { en } from "./en";
import { uk } from "./uk";

/*
 * The full dictionaries, and whether each has arrived.
 *
 * This is the server's copy: a server answers in the language of whoever asks,
 * so it holds both from the start. The browser build replaces this module with
 * `dictionaries.browser.ts` (`next.config.ts`), which downloads the one
 * language on screen. Tests and fixture bundles run this copy.
 */
export const DICTS: Record<Locale, Dictionary> = { en, uk };

/** Whether `locale` is here in full. */
export function dictionaryReady(locale: Locale): boolean {
  return locale in DICTS;
}

/** Brings `locale` in. Rejects when the download failed; a later call tries again. */
export async function loadDictionary(locale: Locale): Promise<void> {
  if (!dictionaryReady(locale)) throw new Error(`no dictionary for ${locale}`);
}
