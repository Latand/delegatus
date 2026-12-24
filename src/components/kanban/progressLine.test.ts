import { afterEach, expect, test } from "bun:test";

import { setLocale, translate, type TFunction } from "@/lib/i18n";
import type { TaskProgress } from "@/lib/tasks/types";

import { PROGRESS_STALE_MS, progressLine } from "./progressLine";

afterEach(() => setLocale("en"));

const NOW = Date.parse("2026-10-26T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const say = (locale: "en" | "uk", value: number, setAt: string, by: TaskProgress["by"]) => {
  /* The age reads the interface language, as the page sets it. */
  setLocale(locale);
  const t = ((key: string, vars?: Record<string, string | number>) => translate(locale, key as never, vars as never)) as TFunction;
  return progressLine(t, { value, setAt, by }, NOW).replace(/\u00a0/g, " ");
};

test("an estimate says its value, its age and who reported it", () => {
  expect(say("en", 35, minutesAgo(18), { kind: "agent", role: "builder", conversationId: "conversation_a" })).toBe("Agent estimate ≈35% · 18m ago · Builder");
});

test("an estimate older than a day is called the last one", () => {
  expect(say("en", 50, new Date(NOW - PROGRESS_STALE_MS - 3 * 3_600_000).toISOString(), { kind: "agent", role: null, conversationId: null })).toBe("Last agent estimate ≈50% · 27h ago · agent");
});

test("the words are Ukrainian under the Ukrainian interface", () => {
  expect(say("uk", 35, minutesAgo(18), { kind: "operator" })).toBe("Оцінка агента ≈35% · 18 хв тому · оператор");
});
