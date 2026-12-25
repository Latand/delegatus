"use client";

import type { ReactNode } from "react";

import { zonedHour, type DayActivity, type Interval } from "@/lib/activity/method";
import { weekOfDay } from "@/lib/activity/range";
import type { ActivityTokensResponse } from "@/lib/activity/tokenReport";
import { tokenTotal } from "@/lib/activity/tokenUsage";
import type { Locale } from "@/lib/i18n";

import { Columns, type ChartColumn, type TokenBar } from "./Columns";
import { columnHours, dayLong, dayMonth, dayShort, hoursNumber, hoursText, monthShort, orMore, scopeHosts } from "./format";
import { MARK_FILL, markStyle } from "./marks";
import { brief, exact } from "./tokenParts";
import { dayMissing, daysAgents, daysHours, runningDay, type TimeView } from "./view";

/*
 * When the work was: the person's hours beside the agents', and the tokens
 * under them, per day, per week past a month, per month past four. One day is
 * its own picture, the clock from midnight to midnight with the stretches as
 * they were.
 */

const HOUR = 3_600_000;
const MINUTE = 60_000;

type Grain = "day" | "week" | "month";

/** The days a column stands for: one, a Monday week, or a month. */
export function groupDays(days: readonly DayActivity[]): { grain: Grain; groups: DayActivity[][] } {
  const grain = days.length <= 31 ? "day" : days.length <= 124 ? "week" : "month";
  if (grain === "day") return { grain, groups: days.map((day) => [day]) };
  const groups: DayActivity[][] = [];
  let open = "";
  for (const day of days) {
    const key = grain === "week" ? weekOfDay(day.date) : day.date.slice(0, 7);
    if (key === open) groups.at(-1)!.push(day);
    else { open = key; groups.push([day]); }
  }
  return { grain, groups };
}

const sumOf = (entry: ActivityTokensResponse["series"][number]) => entry.parts.reduce((sum, part) => sum + tokenTotal(part.counts), 0);

/** The tokens of each column. Past 92 days the server counts them by the week,
    so under months they stay weeks, each at its own place in its month. */
export function tokenBars(series: ActivityTokensResponse["series"], { grain, groups }: { grain: Grain; groups: ReadonlyArray<ReadonlyArray<Pick<DayActivity, "start" | "end">>> }, locale: Locale): TokenBar[] {
  const starts = groups.flatMap((days, column) => days.map((day, index) => ({ end: day.end, column, place: column + index / days.length })));
  let next = 0;
  const placed = series.map((entry) => {
    while (next < starts.length - 1 && starts[next]!.end <= entry.start) next += 1;
    return { entry, ...starts[next]! };
  });
  if (grain === "month") return placed.map(({ entry, place }, index) => ({ from: place, to: placed[index + 1]?.place ?? groups.length, value: sumOf(entry), text: brief(sumOf(entry), locale), unread: !entry.counted }));
  return groups.map((_, column) => {
    const own = placed.filter((row) => row.column === column).map((row) => row.entry);
    const value = own.reduce((sum, entry) => sum + sumOf(entry), 0);
    const missed = own.some((entry) => !entry.counted);
    return { from: column, to: column + 1, value, text: value ? orMore(brief(value, locale, missed), missed) : missed ? "?" : "", unread: missed && value === 0 };
  });
}

/** `tokens` is null while they are not known. */
export function TimeChart({ view, tokens }: { view: TimeView; tokens: ActivityTokensResponse | null }) {
  const { data, unread, locale, t } = view;
  const tz = data.params.tz;
  if (data.days.length === 1) return <><DayClock day={data.days[0]!} view={view} tokens={tokens} /><DayTable view={view} tokens={null} /></>;
  const grouped = groupDays(data.days);
  const { grain, groups } = grouped;
  const running = runningDay(data);
  const columns: ChartColumn[] = groups.map((days) => {
    const first = days[0]!;
    const hours = days.reduce((sum, day) => sum + day.humanHours, 0);
    const wall = days.reduce((sum, day) => sum + day.wallMs, 0);
    const missed = days.some((day) => !day.coverage.complete || dayMissing(day));
    const nothingRead = unread || (missed && hours === 0);
    return {
      key: first.date,
      tick: grain === "month" ? monthShort(first, locale, tz) : grain === "week" ? dayMonth(first, locale, tz)
        : groups.length <= 7 ? dayShort(first, locale, tz) : dayMonth(first, locale, tz),
      now: running !== null && days.includes(running),
      bars: [
        { value: unread ? 0 : hours, text: nothingRead ? "?" : hours ? orMore(hoursNumber(hours, locale), missed) : "" },
        { value: wall / HOUR, text: columnHours(wall, days.some((day) => !day.agentCoverage.complete), locale) },
      ],
      unread: nothingRead,
    };
  });
  return (
    <>
      <Columns
        columns={columns}
        fills={[MARK_FILL.you, MARK_FILL.supervised]}
        tickGap={grain === "month" || groups.length <= 7 ? 8 : 48}
        unreadLabel={t("activityPage.notReadLabel")}
        axis={(value, top) => top ? hoursText(value, locale, t) : hoursNumber(value, locale)}
        tokens={tokens && tokenBars(tokens.series, grouped, locale)}
        tokensFill={MARK_FILL.tokens}
      />
      <DayTable view={view} tokens={tokens} />
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* One day by the clock                                                     */
/* ------------------------------------------------------------------------ */

/** Stretches that touch are one: what they were spent on is in the list. */
export function joined(spans: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && start - last.end <= MINUTE) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

function DayClock({ day, view, tokens }: { day: DayActivity; view: TimeView; tokens: ActivityTokensResponse | null }) {
  const { data } = view;
  const now = data.range.now;
  const span = day.end - day.start;
  const place = (at: Interval) => ({ left: `${((Math.max(at.start, day.start) - day.start) / span) * 100}%`, width: `${((Math.min(at.end, day.end) - Math.max(at.start, day.start)) / span) * 100}%` });
  const cut = (gaps: readonly Interval[]) => gaps.filter((gap) => gap.start < day.end && gap.end > day.start).map((gap) => ({ start: gap.start, end: Math.min(gap.end, now) }));
  const hosts = scopeHosts(data);
  /* Tokens are kept by the hour for three months. A day without any has no lane for them. */
  const hours = tokens?.params.bucket === "hour" ? tokens.series.filter((entry) => entry.start < now) : [];
  const most = Math.max(0, ...hours.map(sumOf));
  const lane = (kind: "you" | "supervised" | "tokens", unread: readonly Interval[], marks: ReactNode) => (
    <div className="relative h-12 overflow-hidden rounded-[6px] max-sm:h-11" style={{ background: "var(--mark-track)" }} data-activity-lane={kind}>
      {unread.map((gap) => <span key={gap.start} className="absolute inset-y-0" style={{ ...place(gap), ...markStyle("unread") }} />)}
      {marks}
    </div>
  );
  const stretches = (kind: "you" | "supervised", spans: readonly Interval[]) => joined(spans).map((entry) => <span key={entry.start} className="absolute inset-y-0 min-w-[2px] rounded-[3px]" style={{ ...place(entry), background: MARK_FILL[kind] }} />);
  return (
    <div className="relative mt-1 grid w-full gap-1.5" aria-hidden data-activity-clock={day.date}>
      {lane("you", cut(hosts.flatMap((host) => host.unread)), stretches("you", day.human))}
      {lane("supervised", cut(hosts.flatMap((host) => host.agentsUnread ?? [])), stretches("supervised", day.agent))}
      {most > 0 ? lane("tokens", hours.filter((entry) => !entry.counted), hours.map((entry) => <span key={entry.start} className="absolute bottom-0 border-r-2 border-transparent bg-clip-padding" style={{ ...place(entry), height: `${(sumOf(entry) / most) * 100}%`, backgroundColor: MARK_FILL.tokens }} />)) : null}
      <div className="relative h-4 text-ui tabular-nums text-secondary">
        {[0, 6, 12, 18, 24].map((tick) => <span key={tick} className="absolute top-0" data-activity-hour={tick} style={{ left: `${((zonedHour(day.date, tick, data.params.tz) - day.start) / span) * 100}%`, transform: tick === 0 ? "none" : tick === 24 ? "translateX(-100%)" : "translateX(-50%)" }}>{String(tick).padStart(2, "0")}</span>)}
      </div>
      {now > day.start && now < day.end ? <span className="absolute -top-1 bottom-5 w-0.5 rounded-full bg-primary" style={{ left: `${((now - day.start) / span) * 100}%` }} /> : null}
    </div>
  );
}

/** The chart as a table, for a screen reader. */
function DayTable({ view, tokens }: { view: TimeView; tokens: ActivityTokensResponse | null }) {
  const { data, locale, t } = view;
  const spent = tokens?.params.bucket === "day" ? new Map(tokens.series.map((entry) => [entry.start, entry.counted ? exact(sumOf(entry), locale) : t("activityPage.notRead")])) : null;
  return (
    <div className="sr-only">
      <table>
        <caption>{t("activityPage.chart")}</caption>
        <thead><tr><th scope="col">{t("activity.table.day")}</th><th scope="col">{t("activityPage.you")}</th><th scope="col">{t("activityPage.agents")}</th>{spent ? <th scope="col">{t("activity.tokens.figure")}</th> : null}</tr></thead>
        <tbody>
          {data.days.map((day) => <tr key={day.date}><th scope="row">{dayLong(day, locale, data.params.tz)}</th><td>{daysHours([day], view).spoken}</td><td>{daysAgents([day], view).spoken}</td>{spent ? <td>{spent.get(day.start)}</td> : null}</tr>)}
        </tbody>
      </table>
    </div>
  );
}
