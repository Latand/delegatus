"use client";

import { holdsProject, type DayActivity, type Interval } from "@/lib/activity/method";
import type { ActivityProjectRow, ActivityResponse } from "@/lib/activity/report";
import type { Locale, TFunction } from "@/lib/i18n";

import { agentHours, dateText, datesText, hostName, hoursText, listUnread, nameList, nothingRead, orMore, projectNames, scopeHosts } from "./format";

/*
 * One answer of GET /api/activity as the page speaks of it: its figures, the
 * projects' names, and what was not read.
 */

const MINUTE = 60_000;

export interface TimeView {
  data: ActivityResponse;
  names: ReadonlyMap<string | null, string>;
  /** None of the person's input was read for the figures shown. */
  unread: boolean;
  /** None of it was read for any project: what the project rows go by. */
  listUnread: boolean;
  /** The agents' time has been indexed: before that it is not known at all. */
  indexed: boolean;
  locale: Locale;
  t: TFunction;
}

export function timeView(data: ActivityResponse, locale: Locale, t: TFunction): TimeView {
  return { data, names: projectNames(data.projects, t), unread: nothingRead(data), listUnread: listUnread(data), indexed: data.coverage.agentIndex === "ok", locale, t };
}

/** A figure on screen and as it is read aloud. */
export interface Figure { text: string; spoken: string }

export const figure = (value: string, lower: boolean, t: TFunction, spoken = value): Figure => ({ text: orMore(value, lower), spoken: lower ? t("activityPage.atLeast", { value: spoken }) : spoken });
export const notRead = (t: TFunction): Figure => ({ text: "?", spoken: t("activityPage.notRead") });
const ZERO: Figure = { text: "0", spoken: "0" };

/** Hours of a person: `33+ h` where something was not read, `?` where that would be "at least nothing". */
export function hoursFigure(hours: number, { unread, lower }: { unread: boolean; lower: boolean }, view: Pick<TimeView, "locale" | "t">): Figure {
  if (unread || (lower && hours === 0)) return notRead(view.t);
  return hours === 0 ? ZERO : figure(hoursText(hours, view.locale, view.t), lower, view.t);
}

export function agentsFigure(ms: number, lower: boolean, { indexed, locale, t }: Pick<TimeView, "indexed" | "locale" | "t">): Figure {
  if (!indexed) return { text: "…", spoken: t("activity.fig.indexing") };
  const text = agentHours(ms, lower, locale, t);
  if (text === null) return lower ? notRead(t) : ZERO;
  return figure(text, lower, t);
}

/** A day whose zero says nothing: a workday with agents at work and no input
    read. The flag is about the whole day, so on a project's page it counts only
    where the agents worked on that project. */
export const dayMissing = (day: DayActivity) => day.wallMs >= MINUTE && (day.missingSource?.includes("agent-activity") ?? false);

/** The person's hours over some days, as one figure. */
export function daysHours(days: readonly DayActivity[], view: TimeView): Figure {
  const hours = days.reduce((sum, day) => sum + day.humanHours, 0);
  const lower = days.some((day) => !day.coverage.complete || dayMissing(day));
  return hoursFigure(hours, { unread: view.unread, lower }, view);
}

export function daysAgents(days: readonly DayActivity[], view: TimeView): Figure {
  return agentsFigure(days.reduce((sum, day) => sum + day.wallMs, 0), days.some((day) => !day.agentCoverage.complete), view);
}

/** A project's hours as its line prints them: the figures its own page opens
    with, unknown days included. One known only by its tokens has no row. */
export function projectFigures(row: ActivityProjectRow | null, project: string | null, view: TimeView): { you: Figure; agents: Figure } {
  const { days, coverage } = view.data;
  const hosts = coverage.hosts.filter((host) => holdsProject(host, project));
  const missing = days.some((day) => dayMissing(day) && row?.unclearDays.includes(day.date));
  return {
    you: hoursFigure(row?.humanHours ?? 0, { unread: view.listUnread, lower: missing || hosts.some((host) => host.unread.length > 0) }, view),
    agents: agentsFigure(row?.wallMs ?? 0, hosts.some((host) => (host.agentsUnread ?? []).length > 0), view),
  };
}

/** The day that is running, when the range ends with it. */
export function runningDay(data: ActivityResponse): DayActivity | null {
  const last = data.days.at(-1);
  return last && last.start <= data.range.now && data.range.now < last.end ? last : null;
}

/* ------------------------------------------------------------------------ */
/* What was not read                                                        */
/* ------------------------------------------------------------------------ */

/** Some days of the period in words, as `{hours} … were not read`: all of it,
    all up to a date, one or two runs of dates, and past that how many days
    there are. `partly`: every day has a gap, and yet something was read. */
function unreadText(hours: string, places: readonly number[], partly: boolean, { data, locale, t }: TimeView): string {
  const { days, params } = data;
  if (places.length === days.length) return t(partly ? "activityPage.unreadPartly" : "activityPage.unreadWhole", { hours });
  const year = days.at(-1)!.date.slice(0, 4);
  const runs: Array<[number, number]> = [];
  for (const place of places) {
    const last = runs.at(-1);
    if (last && place === last[1] + 1) last[1] = place;
    else runs.push([place, place]);
  }
  if (runs.length === 1 && runs[0]![0] === 0) return t("activityPage.unreadBefore", { hours, date: dateText(days[runs[0]![1] + 1]!.start, locale, params.tz, year) });
  return t("activityPage.unreadDays", { hours, days: runs.length > 2 ? t("activity.detail.days", { count: places.length }) : nameList(runs.map(([from, to]) => datesText(days[from]!, days[to]!, locale, params.tz, year)), t) });
}

/** The days one kind of hours was not read for, by their places in the period. */
interface Unread { places: number[]; partly: boolean }

/** Why the hours carry a plus or a question mark, a short sentence each. Days
    no computer was read for are said once, without a name; a computer is named
    with the days it alone was not read for, and past two such computers they
    are only named. The person's hours and the agents' are told apart where
    their days differ. Last come the workdays with agents at work and no request
    of the person's. */
export function timeGaps(view: TimeView): string[] {
  const { data, t } = view;
  const { days, coverage, range } = data;
  const all = Math.min(range.end, range.now) - range.start;
  const unread = (gaps: readonly Interval[]): Unread => ({
    places: days.flatMap((day, place) => gaps.some((gap) => gap.start < day.end && gap.end > day.start) ? [place] : []),
    partly: gaps.reduce((sum, gap) => sum + gap.end - gap.start, 0) < all,
  });
  const hosts = scopeHosts(data).map((host) => ({ name: hostName(host.host, coverage.hosts, t), kinds: [unread(host.unread), unread(host.agentsUnread ?? [])] as const }));
  const everywhere = ([0, 1] as const).map((kind): Unread => ({
    places: days.flatMap((_, place) => hosts.length && hosts.every((host) => host.kinds[kind].places.includes(place)) ? [place] : []),
    partly: hosts.some((host) => host.kinds[kind].partly),
  }));
  const alone = new Map<string, { names: string[]; kinds: Unread[] }>();
  for (const { name, kinds } of hosts) {
    /* Not read at all, a computer needs no dates of its own. */
    const own = kinds.map(({ places, partly }, kind): Unread => ({ partly, places: places.length === days.length && everywhere[kind]!.places.length < days.length ? places : places.filter((place) => !everywhere[kind]!.places.includes(place)) }));
    if (own.every(({ places }) => !places.length)) continue;
    const key = JSON.stringify(own);
    const same = alone.get(key);
    if (same) same.names.push(name);
    else alone.set(key, { names: [name], kinds: own });
  }
  const say = ([yours, agents]: readonly Unread[]) => {
    if (yours!.places.join() === agents!.places.join() && yours!.partly === agents!.partly) return yours!.places.length ? [unreadText(t("activityPage.hours"), yours!.places, yours!.partly, view)] : [];
    return [{ hours: t("activityPage.hoursYours"), ...yours! }, { hours: t("activityPage.hoursAgents"), ...agents! }].flatMap(({ hours, places, partly }) => places.length ? [unreadText(hours, places, partly, view)] : []);
  };
  const lines = say(everywhere).map((line) => line[0]!.toUpperCase() + line.slice(1));
  if (alone.size > 2) lines.push(t("activityPage.hostsUnread", { hosts: nameList([...alone.values()].flatMap(({ names }) => names), t), what: t("activityPage.unreadPartly", { hours: t("activityPage.hours") }) }));
  else for (const { names, kinds } of alone.values()) lines.push(...say(kinds).map((what) => t("activityPage.hostsUnread", { hosts: nameList(names, t), what })));
  const silent = days.filter((day, place) => dayMissing(day) && !hosts.some((host) => host.kinds.some(({ places }) => places.includes(place)))).length;
  if (silent) lines.push(t("activityPage.silentDays", { count: silent }));
  return lines;
}
