import { DICTS } from "@/lib/i18n/dictionaries";

import type { en } from "./en";

export type Locale = "en" | "uk";
export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>>;
export type Message = string | PluralForms;
export type Dictionary = Record<string, Message>;
export type MessageKey = keyof typeof en;
export type TFunction = (key: MessageKey, params?: Record<string, string | number>) => string;

const PLURAL_RULES: Partial<Record<Locale, Intl.PluralRules>> = {};

function interpolate(text: string, params?: Record<string, string | number>): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole,
  );
}

/** Whether a key built from data (a role id, a reasoning tier) has a text. */
export function hasMessage(key: string): key is MessageKey {
  return key in DICTS.en || key in DICTS.uk;
}

/** Pure lookup shared by server callers and the client locale hook. */
export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  /* The browser holds one language: a line asked for in the other one is drawn
     in the language that is here, never as its key. */
  const spoken = DICTS[locale][key] ? locale : DICTS.en[key] ? "en" : "uk";
  const entry = (DICTS[spoken][key] ?? key) as Message;
  let text: string;
  if (typeof entry === "string") {
    text = entry;
  } else {
    const count = typeof params?.count === "number" ? params.count : 0;
    const rules = PLURAL_RULES[spoken] ??= new Intl.PluralRules(spoken === "uk" ? "uk-UA" : "en-US");
    const form = rules.select(count);
    text = entry[form] ?? entry.other ?? entry.one ?? "";
  }
  return interpolate(text, params);
}
