"use client";

import { ArrowLeft, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ActivityResponse } from "@/lib/activity/report";
import type { ActivityTokensResponse } from "@/lib/activity/tokenReport";
import { tokenTotal } from "@/lib/activity/tokenUsage";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";

import { Answer, Elsewhere } from "./Answer";
import { ACTION, RING } from "./controls";
import { clockText, datesLabel, projectName } from "./format";
import { MARK_FILL, MarkPatterns } from "./marks";
import { projectFromSearch, rangeFromSearch, todayIn, writeRange, type PageRange } from "./pageParams";
import { PeriodControl, presetLabel } from "./PeriodControl";
import { ProjectsList } from "./ProjectsList";
import { TimeChart } from "./TimeChart";
import { codexElsewhere, nothingText, tokenFigures, tokenGaps } from "./tokenFigures";
import { useAnswer } from "./useAnswer";
import { daysAgents, daysHours, notRead, runningDay, timeGaps, timeView, type Figure, type TimeView } from "./view";

/*
 * Activity: the hours a person and their agents worked and what they spent,
 * for a chosen period. One table answers for today and for the period, the
 * chart beside it says when, and the list under it on what. A phone and a
 * desktop draw the same parts. How hours are counted is the server's own
 * business (docs/design/activity-dashboard.md).
 */

/** The query of one read of the hours. */
export function activityQuery(range: PageRange, project: string | null): string {
  const search = new URLSearchParams();
  writeRange(search, range);
  if (project !== null) search.set("project", project);
  return search.toString();
}

/** The query of one read of the tokens, with every project named. */
export function tokensQuery(range: PageRange, project: string | null): string {
  return `${activityQuery(range, project)}&stack=kind&list=project&top=all`;
}

const TODAY: PageRange = { preset: "today" };

/** Tokens stand beside hours only when both are of the same dates and project. */
function beside(tokens: ActivityTokensResponse | null, data: ActivityResponse, from: string, to: string): ActivityTokensResponse | null {
  return tokens && tokens.params.from === from && tokens.params.to === to && (tokens.scope?.project ?? null) === (data.scope?.project ?? null) ? tokens : null;
}

export function ActivityPage({ initialRange, initialProject = null }: { initialRange: PageRange; initialProject?: string | null }) {
  const { t, locale } = useLocale();
  const [range, setRange] = useState<PageRange>(initialRange);
  const [project, setProject] = useState<string | null>(initialProject);

  const time = useAnswer<ActivityResponse>({ path: "/api/activity", query: activityQuery(range, project) });
  const tokens = useAnswer<ActivityTokensResponse>({ path: "/api/activity/tokens", query: tokensQuery(range, project) });
  const data = time.answer;
  const shown = useMemo(() => data ? timeView(data, locale, t) : null, [data, locale, t]);
  const running = data && data.days.length > 1 ? runningDay(data) : null;
  /* A long period is counted by the week, so today is asked for by itself. */
  const today = useAnswer<ActivityTokensResponse>({ path: "/api/activity/tokens", query: tokensQuery(TODAY, project), enabled: running !== null });

  /* The address says what is shown, so a reload or a shared link opens the
     same page. Narrowing to a project is a step Back undoes. */
  useEffect(() => {
    const url = new URL(window.location.href);
    /* Links to the views this page once had. */
    for (const key of ["view", "member", "stack", "list"]) url.searchParams.delete(key);
    writeRange(url.searchParams, range);
    if (project === null) url.searchParams.delete("project");
    else url.searchParams.set("project", project);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  }, [range, project]);
  useEffect(() => {
    const back = () => {
      setProject(projectFromSearch(window.location.search));
      setRange(rangeFromSearch(window.location.search));
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  const narrow = useCallback((next: string | null) => {
    setProject(next);
    const url = new URL(window.location.href);
    if (next === null) url.searchParams.delete("project");
    else url.searchParams.set("project", next);
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    /* What changed is at the top of the page. */
    document.querySelector("[data-activity-page]")?.scrollTo?.({ top: 0 });
  }, []);

  const dates = data?.days.length ? { from: data.days[0]!.date, to: data.days.at(-1)!.date } : null;
  const name = project === null ? null : shown?.names.get(data?.scope?.project ?? project) ?? projectName(project, data?.scope?.name ?? tokens.answer?.scope?.name ?? null, t);
  const failure = time.failed ? (data ? t("activityPage.stale", { time: clockText(data.generatedAt, locale, data.params.tz) }) : t("activityPage.failed"))
    : tokens.failed || today.failed ? t("activityPage.tokensFailed") : null;

  return (
    <div className="h-full overflow-y-auto bg-canvas text-primary" data-activity-page="">
      <MarkPatterns />
      <main className="mx-auto max-w-[1080px] px-6 pb-12 pt-5 max-sm:px-3 max-sm:pt-2">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/" aria-label={t("activity.back")} title={t("activity.back")} className={`-ml-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-secondary hover:bg-sunken hover:text-primary max-sm:h-11 max-sm:w-11 ${RING}`} data-activity-back="">
            <ArrowLeft className="h-[18px] w-[18px]" aria-hidden />
          </a>
          <h1 className="text-[18px] font-semibold tracking-[-0.01em] max-sm:-ml-2 max-sm:mr-auto">{t("activity.title")}</h1>
          <PeriodControl range={range} shown={dates} today={data ? todayIn(data.params.tz) : null} onChange={setRange} locale={locale} t={t} />
        </header>

        {name !== null ? (
          <span role="group" aria-label={t("activity.filter.showing", { project: name })} className="mt-4 inline-flex min-w-0 max-w-full items-center rounded-control bg-accent-soft text-body font-semibold text-primary" data-activity-scope="">
            <span className="min-w-0 py-1 pl-3 [overflow-wrap:anywhere]">{name}</span>
            <button type="button" onClick={() => narrow(null)} aria-label={t("activity.filter.clear")} title={t("activity.filter.clear")} className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-secondary hover:text-primary max-sm:h-11 max-sm:w-11 ${RING}`} data-activity-scope-clear="">
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </span>
        ) : null}

        {failure !== null ? (
          <div role="alert" className="mt-5 flex gap-3 text-[14px] leading-5 max-sm:mt-2" data-activity-failed="">
            <span aria-hidden className="mt-3 h-2 w-2 shrink-0 rounded-full bg-danger max-sm:mt-[18px]" />
            {/* Wrapped, the button stands under the first letter of the sentence. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-3">
              <span className="py-1.5 max-sm:py-3">{failure}</span>
              <button type="button" onClick={() => { for (const read of [time, tokens, today]) if (read.failed) read.retry(); }} className={`${ACTION} -ml-2.5`}>{t("activity.retry")}</button>
            </div>
          </div>
        ) : null}

        <div className={failure !== null && data ? "mt-4 max-sm:mt-1" : "mt-8 max-sm:mt-5"}>
          {shown ? (
            <Body
              view={shown}
              tokens={beside(tokens.answer, shown.data, dates!.from, dates!.to)}
              today={running && beside(today.answer, shown.data, running.date, running.date)}
              tokensFailed={tokens.failed}
              todayFailed={today.failed}
              onProject={narrow}
              dim={time.loading}
              locale={locale}
              t={t}
            />
          ) : time.failed ? null : <Waiting label={t("common.loadingCap")} />}
        </div>
      </main>
    </div>
  );
}

/** The answer keeps the width it reads best at; the chart takes the rest. */
const BESIDE = "grid items-start gap-x-8 gap-y-5 min-[800px]:grid-cols-[340px_minmax(0,1fr)] min-[900px]:grid-cols-[400px_minmax(0,1fr)] min-[900px]:gap-x-12";

function Body({ view, tokens, today, tokensFailed, todayFailed, onProject, dim, locale, t }: {
  view: TimeView;
  /** The spend of the period and of the running day, null while either is not known. */
  tokens: ActivityTokensResponse | null;
  today: ActivityTokensResponse | null;
  tokensFailed: boolean;
  todayFailed: boolean;
  onProject(project: string): void;
  dim: boolean;
  locale: Locale;
  t: TFunction;
}) {
  const { data, unread, indexed } = view;
  const { totals, range, days } = data;
  const running = days.length > 1 ? runningDay(data) : null;
  const waiting: Figure = { text: "…", spoken: t("common.loadingCap") };
  const spend = (answer: ActivityTokensResponse | null, failed: boolean) => {
    if (answer) return tokenFigures(answer, locale, t);
    const missing = failed ? notRead(t) : waiting;
    return { tokens: missing, price: missing };
  };
  const spent = spend(tokens, tokensFailed);
  const spentToday = running ? [spend(today, todayFailed)] : [];
  /* Everything was read and there was no work. Without counted time the
     tokens decide whether there is anything to show. */
  const quiet = !unread && indexed && totals.coverage.complete && totals.agentCoverage.complete && totals.humanMs === 0 && totals.wallMs === 0;
  if (quiet && !tokens && !tokensFailed) return <Waiting label={waiting.spoken} />;
  const elsewhere = tokens && codexElsewhere(tokens, locale, t);
  if (quiet && !(tokens && tokenTotal(tokens.totals))) return (
    <div className={dim ? "opacity-50" : ""}>
      <p className="max-w-[64ch] text-title font-semibold" data-activity-loaded={range.key} data-activity-empty="">{nothingText(tokens, locale, t)}</p>
      {elsewhere ? <Elsewhere text={elsewhere} /> : null}
    </div>
  );

  return (
    <div className={`transition-opacity motion-reduce:transition-none ${dim ? "opacity-50" : ""}`} aria-busy={dim} data-activity-loaded={range.key}>
      <div className={BESIDE}>
        <Answer
          columns={[...(running ? [t("activity.range.today")] : []), range.key === "custom" ? datesLabel(days[0]!.date, days.at(-1)!.date, locale) : presetLabel(range.key, t)]}
          rows={[
            { key: "you", label: t("activityPage.you"), color: MARK_FILL.you, first: true, figures: [...(running ? [daysHours([running], view)] : []), daysHours(days, view)] },
            { key: "agents", label: t("activityPage.agents"), color: MARK_FILL.supervised, figures: [...(running ? [daysAgents([running], view)] : []), daysAgents(days, view)] },
            { key: "tokens", label: t("activity.tokens.figure"), color: MARK_FILL.tokens, figures: [...spentToday, spent].map((entry) => entry.tokens) },
            { key: "price", label: t("activityPage.price"), figures: [...spentToday, spent].map((entry) => entry.price) },
          ]}
          gaps={[...(indexed ? [] : [t("activity.fig.indexing")]), ...timeGaps(view), ...(tokens ? tokenGaps(tokens, locale, t) : [])]}
          elsewhere={elsewhere}
        />
        <div className="min-w-0"><TimeChart view={view} tokens={tokens} /></div>
      </div>
      {data.scope ? null : <ProjectsList view={view} tokens={tokens} missing={spent.tokens} onSelect={onProject} />}
    </div>
  );
}

/** The page's shape while its first answer is on the way. */
function Waiting({ label }: { label: string }) {
  const bar = "rounded-control bg-border/60 motion-safe:animate-pulse";
  return (
    <div role="status" data-activity-skeleton="">
      <span className="sr-only">{label}</span>
      <div aria-hidden className={BESIDE}>
        <div className="grid gap-3">{[85, 70, 70, 60].map((width, index) => <div key={index} className={`${bar} h-8`} style={{ width: `${width}%` }} />)}</div>
        <div className={`${bar} h-[240px] max-sm:h-[190px]`} />
      </div>
      <div aria-hidden className="mt-8 grid gap-3">{[92, 84, 88, 70, 76].map((width) => <div key={width} className={`${bar} h-8`} style={{ width: `${width}%` }} />)}</div>
    </div>
  );
}
