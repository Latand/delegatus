import type { Say } from "./data";

/** The Viewer keeps the reader's language here; the page is drawn once in it. */
export const LOCALE: "uk" | "en" = (() => {
  try { return localStorage.getItem("llv_lang") === "en" ? "en" : "uk"; } catch { return "uk"; }
})();

export const say = (pair: Say): string => pair[LOCALE === "uk" ? 0 : 1];
export const text = (uk: string, en: string): string => LOCALE === "uk" ? uk : en;

/** «3 етапи», «5 етапів», "3 stages". */
export function count(n: number, uk: readonly [one: string, few: string, many: string], en: readonly [one: string, other: string]): string {
  if (LOCALE === "en") return `${n} ${n === 1 ? en[0] : en[1]}`;
  const ten = n % 10, hundred = n % 100;
  return `${n} ${ten === 1 && hundred !== 11 ? uk[0] : ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14) ? uk[1] : uk[2]}`;
}
export const stagesOf = (n: number) => count(n, ["етап", "етапи", "етапів"], ["stage", "stages"]);
export const talksOf = (n: number) => count(n, ["розмова", "розмови", "розмов"], ["conversation", "conversations"]);
export const shotsOf = (n: number) => count(n, ["зображення", "зображення", "зображень"], ["image", "images"]);
