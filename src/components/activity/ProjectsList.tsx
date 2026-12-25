"use client";

import { ArrowDown, ChevronRight, Search } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import type { ActivityTokensResponse } from "@/lib/activity/tokenReport";
import { tokenTotal } from "@/lib/activity/tokenUsage";

import { QUIET, RING } from "./controls";
import { projectName } from "./format";
import { MARK_FILL } from "./marks";
import { tokensFigure } from "./tokenFigures";
import { notRead, projectFigures, type Figure, type TimeView } from "./view";

/*
 * On what: a line per project with the person's hours, the agents' and the
 * tokens. A heading sorts the list, and the bar draws what it is sorted by.
 * Pressing a line narrows the whole page to that project.
 */

type Measure = "you" | "agents" | "tokens";
const MEASURES: readonly Measure[] = ["you", "agents", "tokens"];
const FILLS: Record<Measure, string> = { you: MARK_FILL.you, agents: MARK_FILL.supervised, tokens: MARK_FILL.tokens };

interface Line { key: string; name: string; values: Record<Measure, number>; figures: Record<Measure, Figure> }

const REST = "other";

/** The projects of both answers, by key: some spend tokens in a period without counted time. */
function projectLines(view: TimeView, tokens: ActivityTokensResponse | null, missing: Figure): Line[] {
  const { data, names, listUnread, locale, t } = view;
  const spent = new Map(tokens?.list.map((row) => [row.key, tokenTotal(row.counts)]));
  /* `other` is what is left past the server's five hundred projects: while it
     holds any tokens, a project that is not listed may be one of them. */
  const folded = (spent.get(REST) ?? 0) > 0;
  const tokensOf = (key: string) => !tokens ? missing : folded && !spent.has(key) ? notRead(t) : tokensFigure(spent.get(key) ?? 0, tokens, locale, t);
  const lines = data.projects
    .filter((row) => row.humanMs > 0 || row.wallMs > 0 || row.requests > 0 || !row.coverage.complete || spent.get(row.project ?? ""))
    .map((row): Line => ({
      key: row.project ?? "",
      name: names.get(row.project) ?? t("activity.unattributed"),
      values: { you: listUnread ? 0 : row.humanHours, agents: row.wallMs, tokens: spent.get(row.project ?? "") ?? 0 },
      figures: { ...projectFigures(row, row.project, view), tokens: tokensOf(row.project ?? "") },
    }));
  const known = new Set(lines.map((line) => line.key));
  for (const row of tokens?.list ?? []) {
    if (known.has(row.key) || row.key === REST) continue;
    lines.push({ key: row.key, name: projectName(row.key || null, row.name, t), values: { you: 0, agents: 0, tokens: spent.get(row.key)! }, figures: { ...projectFigures(null, row.key || null, view), tokens: tokensOf(row.key) } });
  }
  return lines;
}

/** How many lines are open from the start: twelve, or all of a list that is
    hardly longer. The rest are behind one press. */
const linesShown = (count: number) => count <= 14 ? count : 12;

/** Every word must appear in the name or the key. */
export function matchesProject(label: string, project: string, query: string): boolean {
  const haystack = `${label} ${project}`.toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}

/* Every line takes its columns from the list, so a figure is as wide as it needs.
   On the narrowest phones the name keeps its room and the agents' hours stand over their minutes. */
const GRID = "grid grid-cols-[minmax(0,5fr)_minmax(0,4fr)_repeat(3,minmax(84px,auto))_16px] gap-x-4 max-sm:grid-cols-[minmax(68px,1fr)_repeat(3,auto)_12px] max-sm:gap-x-2.5";
const LINE = "col-span-full grid grid-cols-subgrid items-center";

export function ProjectsList({ view, tokens, missing, onSelect }: {
  view: TimeView;
  /** Null while they are not known. */
  tokens: ActivityTokensResponse | null;
  /** What stands in their place until then. */
  missing: Figure;
  onSelect(project: string): void;
}) {
  const { listUnread, t } = view;
  const [chosen, setSort] = useState<Measure | null>(null);
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const sort = chosen ?? (listUnread ? "agents" : "you");

  const lines = useMemo(() => {
    const order = [sort, ...MEASURES.filter((measure) => measure !== sort)];
    return projectLines(view, tokens, missing).sort((a, b) => order.reduce((found, measure) => found || b.values[measure] - a.values[measure], 0));
  }, [view, tokens, missing, sort]);
  const found = query.trim() ? lines.filter((line) => matchesProject(line.name, line.key, query)) : lines;
  const shown = all ? found : found.slice(0, linesShown(found.length));
  const most = Math.max(1e-9, ...lines.map((line) => line.values[sort]));
  const labels: Record<Measure, string> = { you: t("activityPage.you"), agents: t("activityPage.agents"), tokens: t("activity.tokens.figure") };

  if (!lines.length) return null;
  return (
    <section aria-labelledby="activity-projects" className="mt-8 max-sm:mt-6" data-activity-projects={lines.length}>
      {all ? (
        <label className="mb-2 flex h-9 items-center gap-2 rounded-control bg-sunken px-3 text-secondary focus-within:ring-2 focus-within:ring-accent/40 max-sm:h-11">
          <Search className="h-4 w-4 shrink-0" aria-hidden />
          <input value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t("activity.filter.searchAria")} placeholder={t("activity.filter.search")} spellCheck={false} autoComplete="off" className="min-w-0 flex-1 bg-transparent text-[14px] text-primary placeholder:text-secondary focus:outline-none" data-activity-search="" />
        </label>
      ) : null}
      <div className={GRID}>
        <div className={`${LINE} h-9 border-b border-border text-ui font-semibold text-secondary max-sm:h-[45px]`}>
          <h2 id="activity-projects" className="text-title text-primary">{t("activityPage.projects")}</h2>
          <span className="max-sm:hidden" />
          {MEASURES.map((measure) => (
            <button key={measure} type="button" aria-pressed={sort === measure} aria-label={t("activity.col.sort", { column: labels[measure] })} onClick={() => setSort(measure)} className={`-mr-2 flex h-full min-w-[calc(100%+16px)] items-center justify-end gap-1 justify-self-end rounded-control pr-2 hover:bg-sunken hover:text-primary max-sm:-mr-1 max-sm:min-w-11 max-sm:pr-1 ${RING} ${sort === measure ? "text-primary" : "text-secondary"}`} data-activity-sort={measure}>
              {sort === measure ? <ArrowDown className="h-3 w-3 shrink-0" strokeWidth={2.5} aria-hidden /> : null}{labels[measure]}
            </button>
          ))}
          <span />
        </div>
        <ul className={LINE}>
          {shown.map((line) => (
            <li key={line.key} className={`${LINE} border-b border-border last:border-b-0`} data-activity-row={line.key}>
              <Press line={line} onSelect={onSelect} spoken={`${line.name}: ${MEASURES.map((measure) => `${labels[measure]} ${line.figures[measure].spoken}`).join(", ")}`}>
                <span className="min-w-0 text-[14px] font-medium leading-5 text-primary [overflow-wrap:anywhere]">{line.name}</span>
                <span className="max-sm:hidden" aria-hidden><span className="block h-1.5 rounded-[2px]" style={{ width: `${line.values[sort] > 0 ? Math.max(0.6, line.values[sort] / most * 100) : 0}%`, background: FILLS[sort] }} /></span>
                {MEASURES.map((measure) => {
                  const { text } = line.figures[measure];
                  return <span key={measure} className={`justify-self-end text-right text-[14px] leading-5 tabular-nums ${measure === "agents" ? "sm:whitespace-nowrap" : "whitespace-nowrap"} ${text === "0" ? "text-secondary" : sort === measure ? "font-semibold text-primary" : "text-primary"}`}>{text}</span>;
                })}
                {line.key ? <ChevronRight className="h-4 w-4 justify-self-end text-muted max-sm:-mr-1" aria-hidden /> : <span />}
              </Press>
            </li>
          ))}
        </ul>
      </div>
      {found.length ? null : <p className="py-4 text-body text-secondary">{t("activity.filter.noMatch")}</p>}
      {shown.length < found.length ? <button type="button" onClick={() => setAll(true)} className={`${QUIET} -ml-2.5 mt-1`} data-activity-more="">{t("activityPage.more", { count: found.length - shown.length })}</button> : null}
    </section>
  );
}

/** A line is pressed whole. Work with no project has no page to open. */
function Press({ line, onSelect, spoken, children }: { line: Line; onSelect(project: string): void; spoken: string; children: ReactNode }) {
  const look = `${LINE} -mx-2 min-h-11 w-[calc(100%+16px)] px-2 py-2`;
  if (!line.key) return <div className={look}>{children}</div>;
  return <button type="button" aria-label={spoken} onClick={() => onSelect(line.key)} className={`${look} rounded-control text-left hover:bg-sunken ${RING}`}>{children}</button>;
}
