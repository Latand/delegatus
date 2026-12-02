import type { Locale, MessageKey, TFunction } from "@/lib/i18n";

/*
 * Every word the two shows draw (design §5.3, §6.2, table 3.4). What the
 * product already names is read from its own keys: the role names, Board,
 * Tick, the board's columns, "Needs you", "Reports", the recommended pill, the
 * two switches and the answered record. The shows' own words are the
 * `onboarding.show.*` keys.
 */

type ShowKey = Extract<MessageKey, `onboarding.show.${string}`>;
type WordOf<Key> = Key extends `onboarding.show.${infer Word}` ? Word : never;
export type ShowWord = WordOf<ShowKey>;

/** Ukrainian: a one-letter word joins the next word and a dash the word before it, so no line ends on either (design §9.6). */
export function joinShortWords(text: string): string {
  const join = (value: string) => value.replace(/(^|[\s«(])([уівйзаоУІВЙЗАО])[ \t\n]+/g, "$1$2\u00a0");
  /* Twice: a match takes the space before the next one-letter word. */
  return join(join(text)).replace(/[ \t\n]+—/g, "\u00a0—");
}

export function showWords(locale: Locale, translate: TFunction) {
  const t: TFunction = (key, vars) => (locale === "uk" ? joinShortWords(translate(key, vars)) : translate(key, vars));
  return {
    w: (word: ShowWord, vars?: Record<string, string | number>) => t(`onboarding.show.${word}` as ShowKey, vars),
    role: (role: "orchestrator" | "builder" | "reviewer") => t(`onboarding.agents.role.${role}`),
    legatus: t("legatus.title"),
    board: t("mobile2.menu.board"),
    /* The tick's own line, "Tick: {summary}", without its summary: the product has the name nowhere else. */
    tick: t("seatTick.line", { summary: "" }).replace(/[:\s]+$/, ""),
    column: (status: "inbox" | "assigned") => t(`kanban.status.${status}`),
    needsYou: (count?: number) => (count ? t("decisions.waiting", { count }) : t("decisions.tab")),
    reports: t("reportLog.title"),
    recommended: t("proto.q.recommended"),
    legatusSwitch: t("settings.legatus.label"),
    mergeSwitch: t("projectSettings.mergeOnReview"),
    merged: t("pipelineBlock.merge.merged"),
    answered: (time: string) => t("decisions.answeredAt", { time }),
    hoursAgo: (n: number) => t("time.agoHour", { n }),
    waitingYou: t("cardState.you.plain"),
  };
}

export type Words = ReturnType<typeof showWords>;
