import { estimateCost } from "@/lib/activity/tokenPrices";
import type { ActivityTokensResponse } from "@/lib/activity/tokenReport";
import { tokenTotal } from "@/lib/activity/tokenUsage";
import type { Locale, TFunction } from "@/lib/i18n";

import { dateText } from "./format";
import { brief, exact, money } from "./tokenParts";
import { figure, notRead, type Figure } from "./view";

/*
 * The spend of a period: its tokens, what they would cost at the providers'
 * API prices, and what of it is not known yet.
 */

/** What is not known of the period's tokens: they are still being counted, or
    the counting starts later than the period does. Null when all is counted. */
function uncounted(answer: ActivityTokensResponse): { from: number | null } | null {
  const { countedFrom, complete } = answer.coverage;
  if (!complete) return { from: null };
  return countedFrom !== null && answer.series.some((bucket) => !bucket.counted) ? { from: countedFrom } : null;
}

/** Tokens of the period or of one project in it, by one rule, so a project's
    line and its page agree. Where something is not counted yet, a figure is at
    least itself and a zero is not known. */
export function tokensFigure(total: number, answer: ActivityTokensResponse, locale: Locale, t: TFunction): Figure {
  const lower = uncounted(answer) !== null;
  if (total === 0) return lower ? notRead(t) : { text: "0", spoken: "0" };
  return figure(brief(total, locale, lower), lower, t, exact(total, locale));
}

/** The period's tokens and their price. A model with no published price makes
    the price a lower bound. */
export function tokenFigures(answer: ActivityTokensResponse, locale: Locale, t: TFunction): { tokens: Figure; price: Figure } {
  const total = tokenTotal(answer.totals);
  const tokens = tokensFigure(total, answer, locale, t);
  if (total === 0) return { tokens, price: tokens };
  const { usd, unpricedModels } = estimateCost(answer.costBasis);
  return { tokens, price: usd === 0 ? { text: "—", spoken: t("activityPage.noPrice") } : figure(money(usd, locale), uncounted(answer) !== null || unpricedModels.length > 0, t) };
}

const firstCounted = (from: number, { params }: ActivityTokensResponse, locale: Locale) => dateText(from, locale, params.tz, params.to.slice(0, 4));

/** Why the tokens may be more, in one sentence, or nothing when all is counted. */
export function tokenGaps(answer: ActivityTokensResponse, locale: Locale, t: TFunction): string[] {
  const gap = uncounted(answer);
  if (!gap) return [];
  return [gap.from === null ? t("activityPage.tokensLower") : t("activityPage.tokensFrom", { date: firstCounted(gap.from, answer, locale) })];
}

/** Codex work outside this machine, as the server estimates it per account and
    day. A server that does not estimate it sends none of this. */
interface CodexElsewhere { accounts: ReadonlyArray<{ days: ReadonlyArray<{ tokens: number }> | null }> }

/** The one line about it, apart from every figure of the page: what the
    accounts were charged beyond the work counted here. Null when there is none
    to tell of. An account whose total was not read makes it a lower bound. */
export function codexElsewhere(answer: ActivityTokensResponse & { codexOutside?: CodexElsewhere | null }, locale: Locale, t: TFunction): string | null {
  const accounts = answer.codexOutside?.accounts ?? [];
  const tokens = accounts.reduce((sum, { days }) => sum + (days ?? []).reduce((all, day) => all + day.tokens, 0), 0);
  if (!tokens) return null;
  const lower = accounts.some(({ days }) => !days);
  return t("activityPage.codexElsewhere", { tokens: figure(brief(tokens, locale, lower), lower, t).text });
}

/** The one sentence in place of a page with no hours and no tokens on it.
    `answer` is null when the tokens could not be read. */
export function nothingText(answer: ActivityTokensResponse | null, locale: Locale, t: TFunction): string {
  if (!answer) return t("activityPage.nothingHours");
  const gap = uncounted(answer);
  if (!gap) return t("activityPage.nothing");
  return gap.from === null ? t("activityPage.nothingCounting") : t("activityPage.nothingFrom", { date: firstCounted(gap.from, answer, locale) });
}
