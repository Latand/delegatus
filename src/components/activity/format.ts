import { dateTimeFormatter } from "@/lib/dateTimeFormatter";
import type { HostReport } from "@/lib/activity/hostSources";
import type { DayActivity } from "@/lib/activity/method";
import type { ActivityProjectRow, ActivityResponse } from "@/lib/activity/report";
import { isOpaqueProjectKey, projectDisplayName } from "@/lib/displayNames";
import type { Locale, TFunction } from "@/lib/i18n";

/*
 * Number and date formats of the Activity page: a person's hours in halves,
 * agents' time as an estimate, dates in the product's language, and the names of
 * projects and computers.
 */

const MINUTE = 60_000;

export function intlLocale(locale: Locale): string {
  return locale === "uk" ? "uk-UA" : "en-GB";
}

/** `27.5`, `27,5`: halves, one decimal only when needed. */
export function hoursNumber(hours: number, locale: Locale): string {
  return new Intl.NumberFormat(intlLocale(locale), { maximumFractionDigits: 1 }).format(hours);
}

/** `27.5 h`, `27,5 год`. */
export function hoursText(hours: number, locale: Locale, t: TFunction): string {
  return t("activity.reportHoursShort", { hours: hoursNumber(hours, locale) });
}

/** Agent time in a figure or a row: whole hours from ten, five-minute steps
    below, null for none: `55 h`, `3 h 35 m`, `35 m`. It is an estimate and is
    never printed to the minute. A lower bound is rounded down, so it never
    claims more than was read. */
export function agentHours(ms: number, lower: boolean, locale: Locale, t: TFunction): string | null {
  const step = ms < 600 * MINUTE ? 5 : 60;
  const minutes = (lower ? Math.floor : Math.round)(ms / MINUTE / step) * step;
  if (minutes === 0) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return t("activity.dur.m", { m });
  return m ? t("activity.dur.hm", { h, m }) : hoursText(h, locale, t);
}

/** The same over a column, which has room for one number: halves below ten
    hours, empty for none. */
export function columnHours(ms: number, lower: boolean, locale: Locale): string {
  const step = ms < 600 * MINUTE ? 0.5 : 1;
  const hours = (lower ? Math.floor : Math.round)(ms / MINUTE / 60 / step) * step;
  return hours ? orMore(hoursNumber(hours, locale), lower) : "";
}

/** A figure that misses a source is at least itself, and the plus follows the
    last digit whatever the unit: `33+ h`, `1 h 15+ m`, `2.1+bn`. */
export function orMore(text: string, lower: boolean): string {
  return lower ? text.replace(/\d(?=\D*$)/, "$&+") : text;
}

/* ------------------------------------------------------------------------ */
/* Dates                                                                    */
/* ------------------------------------------------------------------------ */

const NOON = 12 * 60 * MINUTE;

function format(locale: Locale, tz: string, options: Intl.DateTimeFormatOptions, at: number): string {
  return dateTimeFormatter(intlLocale(locale), tz, options).format(new Date(at));
}

let zone: { name: string; readAt: number } | null = null;
const ZONE_TTL_MS = 30_000;

/** The browser's time zone, read at most once in half a minute: asking is as slow as building a formatter, and a card asks per render.
    A clock that went back past the last read (a corrected clock, a resumed machine) makes the age negative: that is stale, not fresh. */
export function browserZone(): string {
  const now = Date.now();
  const age = now - (zone?.readAt ?? Number.NEGATIVE_INFINITY);
  if (zone && age >= 0 && age < ZONE_TTL_MS) return zone.name;
  let name = "UTC";
  try {
    name = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch { /* the zone stays UTC */ }
  zone = { name, readAt: now };
  return name;
}

/** `Fri 18`, `пт 18`: a day under its column. */
export function dayShort(day: Pick<DayActivity, "start">, locale: Locale, tz: string): string {
  return format(locale, tz, { weekday: "short", day: "numeric" }, day.start + NOON).replace(", ", " ");
}

/** `Wed 23 Sept`, `ср, 23 вер.`: a day in full. */
export function dayLong(day: Pick<DayActivity, "start">, locale: Locale, tz: string): string {
  return format(locale, tz, { weekday: "short", day: "numeric", month: "short" }, day.start + NOON);
}

/** `31 Aug`, `31 серп.`. */
export function dayMonth(day: Pick<DayActivity, "start">, locale: Locale, tz: string): string {
  return format(locale, tz, { day: "numeric", month: "short" }, day.start + NOON);
}

/** `09:00`. */
export function clockText(at: number, locale: Locale, tz: string): string {
  return format(locale, tz, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, at);
}

/** `24 Sept, 14:05`. */
export function dateTimeText(at: number, locale: Locale, tz: string): string {
  return format(locale, tz, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, at);
}

/** `Dec`, `груд.`: a month under its column. */
export function monthShort(day: Pick<DayActivity, "start">, locale: Locale, tz: string): string {
  return format(locale, tz, { month: "short" }, day.start + NOON);
}

/** `1–16 Oct`, `16 Oct` for two `YYYY-MM-DD` dates. */
export function datesLabel(from: string, to: string, locale: Locale): string {
  const a = new Date(`${from}T12:00:00Z`);
  const b = new Date(`${to}T12:00:00Z`);
  /* Across a year change a day and a month name would print both years in full: numbers keep it on one line. */
  if (from.slice(0, 4) !== to.slice(0, 4)) {
    return dateTimeFormatter(intlLocale(locale), "UTC", { day: "2-digit", month: "2-digit", year: "2-digit" }).formatRange(a, b);
  }
  const dayFormatter = dateTimeFormatter(intlLocale(locale), "UTC", { day: "numeric", month: "short" });
  return from === to ? dayFormatter.format(a) : dayFormatter.formatRange(a, b);
}

/** `11 July`, `11 липня`, with its year only when that is not `year`: `11 July 2025`. */
export function dateText(at: number, locale: Locale, tz: string, year: string): string {
  const parts = dateTimeFormatter(intlLocale(locale), tz, { day: "numeric", month: "long", year: "numeric" }).formatToParts(new Date(at));
  const place = parts.findIndex((part) => part.type === "year");
  /* What stands after the year (`2025 р.`) would end a sentence twice. */
  return parts.slice(0, parts[place]!.value === year ? place - 1 : place + 1).map((part) => part.value).join("");
}

/** The first and the last of some days in a row: `15–16 December`, `30 December 2025 – 2 January`. */
export function datesText(from: Pick<DayActivity, "date" | "start">, to: Pick<DayActivity, "date" | "start">, locale: Locale, tz: string, year: string): string {
  const last = dateText(to.start + NOON, locale, tz, year);
  if (from.date === to.date) return last;
  if (from.date.slice(0, 7) === to.date.slice(0, 7)) return `${Number(from.date.slice(8))}–${last}`;
  return `${dateText(from.start + NOON, locale, tz, to.date.slice(0, 4))} – ${last}`;
}

/* ------------------------------------------------------------------------ */
/* Names                                                                    */
/* ------------------------------------------------------------------------ */

export function projectName(project: string | null, name: string | null, t: TFunction): string {
  if (project === null) return t("activity.unattributed");
  if (name) return name;
  return isOpaqueProjectKey(project) ? t("activity.unnamedProject") : projectDisplayName(project);
}

export function projectNames(rows: readonly ActivityProjectRow[], t: TFunction): Map<string | null, string> {
  return new Map(rows.map((row) => [row.project, projectName(row.project, row.name, t)]));
}

export function hostName(host: string, hosts: readonly HostReport[], t: TFunction): string {
  const entry = hosts.find((candidate) => candidate.host === host);
  return entry?.label ?? (entry?.local ? t("activity.hosts.thisHostName") : host);
}

/** `a`, `a and b`, `a, b and 2 more`. */
export function nameList(names: readonly string[], t: TFunction): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return t("activity.list.and2", { a: names[0]!, b: names[1]! });
  return t("activity.list.andMore", { a: names[0]!, b: names[1]!, count: names.length - 2 });
}

/* ------------------------------------------------------------------------ */
/* Trust                                                                    */
/* ------------------------------------------------------------------------ */

/** The hosts whose reading bears on the figures shown: every host, or on a
    project's page the hosts that can hold that project. */
export function scopeHosts(data: ActivityResponse): ActivityResponse["coverage"]["hosts"] {
  return data.coverage.hosts.filter((host) => host.inScope !== false);
}

/** None of your input was read: every expected host was unread for the whole
    range and nothing counted. Agent time may still have been read. */
export function nothingRead(data: ActivityResponse): boolean {
  const window = Math.min(data.range.end, data.range.now) - data.range.start;
  const hosts = scopeHosts(data);
  return data.totals.humanMs === 0 && data.totals.requests === 0 && hosts.length > 0
    && hosts.every((host) => host.unread.reduce((sum, span) => sum + span.end - span.start, 0) >= window);
}

/** None of your input was read for any project: every expected host was
    unread for the whole range and no row counted any. The projects' list
    judges its rows by this, whatever project the page is scoped to. Unscoped,
    the same as `nothingRead`. */
export function listUnread(data: ActivityResponse): boolean {
  const window = Math.min(data.range.end, data.range.now) - data.range.start;
  return data.coverage.hosts.length > 0 && data.projects.every((row) => row.humanMs === 0 && row.requests === 0)
    && data.coverage.hosts.every((host) => host.unread.reduce((sum, span) => sum + span.end - span.start, 0) >= window);
}
