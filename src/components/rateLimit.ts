import type { WindowKey } from "@/lib/burndown";
import { getLocale, translate, type TFunction, type Locale } from "@/lib/i18n";
import { canonicalWindowMinutes, SESSION_WINDOW_MINUTES, WEEKLY_WINDOW_MINUTES } from "@/lib/limitWindows";
import type { RateLimitState } from "@/lib/types";

/** BCP-47 tag for the two supported locales, used by every time formatter here. */
export const localeBcp47 = (locale: Locale = getLocale()): string => (locale === "uk" ? "uk-UA" : "en-US");

/** Visible age label shared by compact quota surfaces. */
export function formatQuotaAsOf(observedAt: number | string | null | undefined, locale: Locale = getLocale(), now: number = Date.now()): string | null {
  if (observedAt === null || observedAt === undefined || observedAt === "") return null;
  const d = typeof observedAt === "number" ? new Date(observedAt * 1000) : new Date(observedAt);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString(localeBcp47(locale), { hour: "2-digit", minute: "2-digit", hour12: false });
  // A bare clock only for a reading of today: an earlier day names its date, so an old reading never looks fresh.
  const sameDay = d.toDateString() === new Date(now).toDateString();
  return translate(locale, "limits.asOf", {
    time: sameDay ? time : `${d.toLocaleDateString(localeBcp47(locale), { day: "numeric", month: "short" })} ${time}`,
  });
}

export function formatRateLimitTime(resetAt: number, locale: Locale): string {
  return new Date(resetAt * 1000).toLocaleTimeString(localeBcp47(locale), {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function rateLimitText(t: TFunction, locale: Locale, rateLimit: Pick<RateLimitState, "resetAt">): string {
  return rateLimit.resetAt
    ? t("rateLimit.badgeUntil", { time: formatRateLimitTime(rateLimit.resetAt, locale) })
    : t("rateLimit.badge");
}

/** Relative "resets in …" phrasing for a quota window, coarsened as the horizon
    grows (minutes → hours → days). Shared by the limits footer and the per-account
    limits detail so both read the same. `resetsAt`/`now` are Unix seconds. */
export function formatResetEta(resetsAt: number, now: number): string {
  const locale = getLocale();
  const s = resetsAt - now;
  if (s <= 60) return translate(locale, "limits.now");
  if (s < 5400) return translate(locale, "limits.inMin", { n: Math.ceil(s / 60) });
  if (s < 129600) return translate(locale, "limits.inHour", { n: Math.ceil(s / 3600) });
  return translate(locale, "limits.inDay", { n: Math.ceil(s / 86400) });
}

/** Label for one quota window, taken from the horizon its data actually carries
    (issue #606): the provider's declared window length wins, and only a value
    that never declared one keeps its tab's nominal name. A provider that stops
    sending a 5-hour window therefore stops being labelled "5h". */
export function windowLabel(t: TFunction, key: WindowKey, windowMinutes: number | null | undefined): string {
  if (typeof windowMinutes !== "number" || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return t(key === "weekly" ? "limits.week" : "limits.5h");
  }
  // Providers round: a week arrives as both 10080 and 10081 minutes, and both
  // mean "Week" rather than "168h".
  const canonical = canonicalWindowMinutes(windowMinutes) ?? windowMinutes;
  if (canonical === WEEKLY_WINDOW_MINUTES) return t("limits.week");
  if (canonical === SESSION_WINDOW_MINUTES) return t("limits.5h");
  if (windowMinutes >= 28 * 1440 && windowMinutes <= 31 * 1440) return t("limits.month");
  if (windowMinutes % 1440 === 0) return t("limits.windowDays", { n: windowMinutes / 1440 });
  if (windowMinutes >= 60) return t("limits.windowHours", { n: Math.round(windowMinutes / 60) });
  return t("limits.windowMinutes", { n: Math.round(windowMinutes) });
}

/** Absolute moment a limits read happened: same-day reads show the hour,
    older ones the date too. Mirrors {@link formatResetClock} so both timestamps
    in an account row read identically. */
export function formatCheckedClock(checkedAt: string): string {
  const d = new Date(checkedAt);
  const time = d.toLocaleTimeString(localeBcp47(), { hour: "2-digit", minute: "2-digit", hour12: false });
  if (Date.now() - d.getTime() < 86_400_000) return time;
  return d.toLocaleDateString(localeBcp47(), { day: "numeric", month: "short" }) + " " + time;
}

/** Absolute moment of a reading that must not look newer than it is: a reading
    from today shows the hour, any earlier calendar day names its date too, so a
    reading from last night never shows a bare clock later than the current time. */
export function formatReadClock(readAt: string, now: number = Date.now()): string {
  const d = new Date(readAt);
  const time = d.toLocaleTimeString(localeBcp47(), { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return d.toLocaleDateString(localeBcp47(), { day: "numeric", month: "short" }) + " " + time;
}

/** Absolute reset moment: a reset on today's calendar date shows the hour, any other day the date too, so a reset tomorrow never reads as earlier than now. */
export function formatResetClock(resetsAt: number, now: number): string {
  const d = new Date(resetsAt * 1000);
  const time = d.toLocaleTimeString(localeBcp47(), { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === new Date(now * 1000).toDateString()) return time;
  return d.toLocaleDateString(localeBcp47(), { day: "numeric", month: "short" }) + " " + time;
}

/** What a conversation at its account's limit waits for: the account and the time its window reopens, as far as the read names them. `now` is Unix seconds. */
export function accountWallText(t: TFunction, { account, resetAt }: { account: string | null; resetAt: number | null }, now: number): string {
  if (resetAt === null) return account ? t("mobile2.board.limitAccount", { account }) : t("mobile2.board.limit");
  const time = formatResetClock(resetAt, now);
  return account ? t("mobile2.board.limitAccountResets", { account, time }) : t("mobile2.board.limitResets", { time });
}
