import { getLocale } from "@/lib/i18n";

export const feedCopy = (en: string, uk: string): string => getLocale() === "uk" ? uk : en;

/** Encrypted collaboration arguments contain no displayable task text. */
export function taskText(value: unknown): string {
  if (typeof value !== "string") return "";
  return /^gAAAAA[A-Za-z0-9_-]{60,}={0,2}$/.test(value)
    ? feedCopy("Task text unavailable", "Текст завдання недоступний") : value;
}
