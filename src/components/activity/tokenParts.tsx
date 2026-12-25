import { modelDisplayName } from "@/lib/agent/models";
import type { Locale, TFunction } from "@/lib/i18n";

import { intlLocale } from "./format";

/*
 * Tokens in words and numbers: compact counts, money and models' names. The
 * task cards print them too, so nothing here loads the price table
 * (tokenFigures.ts does).
 */

/* ------------------------------------------------------------------------ */
/* Numbers                                                                  */
/* ------------------------------------------------------------------------ */

/** «1,8 млрд», «512 млн», «36 тис.». */
export function compact(value: number, locale: Locale): string {
  return new Intl.NumberFormat(intlLocale(locale), { notation: "compact", maximumFractionDigits: value < 1e3 ? 0 : 1 }).format(Math.round(value));
}

/** The same without a fraction nobody reads: `446 млн`, `8,3 млн`. It stands
    beside hours, where the British `79m` would read as minutes: `79M`. A lower bound is rounded down. */
export function brief(value: number, locale: Locale, lower = false): string {
  return new Intl.NumberFormat(locale === "en" ? "en-US" : intlLocale(locale), { notation: "compact", maximumSignificantDigits: value < 1e3 ? 3 : 2, minimumSignificantDigits: 1, roundingPriority: "morePrecision", maximumFractionDigits: 0, roundingMode: lower ? "floor" : "halfExpand" }).format(Math.round(value));
}

export function exact(value: number, locale: Locale): string {
  return new Intl.NumberFormat(intlLocale(locale)).format(Math.round(value));
}

/** «≈ $1 574», cents below ten dollars: the sign leads in both languages, as API price pages print it. */
export function money(value: number, locale: Locale): string {
  return `≈ $${new Intl.NumberFormat(intlLocale(locale), { maximumFractionDigits: value < 10 ? 2 : 0 }).format(value)}`;
}

/* ------------------------------------------------------------------------ */
/* Names                                                                    */
/* ------------------------------------------------------------------------ */

/** `gpt-6.1-sol` → «GPT-6.1 Sol». */
function codexModelName(model: string): string {
  return model.replace(/^gpt-/i, "GPT-").replace(/-([a-z])([a-z]*)$/i, (_, first: string, rest: string) => ` ${first.toUpperCase()}${rest}`);
}

export function modelName(model: string, engine: string | undefined, t: TFunction): string {
  if (!model) return t("activity.tokens.model.unknown");
  if (engine === "codex" || /^gpt-/i.test(model)) return codexModelName(model);
  return modelDisplayName(engine ?? "claude", model);
}
