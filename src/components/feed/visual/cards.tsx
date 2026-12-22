"use client";

import type { ReactNode } from "react";

import { useLocale, type Locale, type TFunction } from "@/lib/i18n";
import { parseCompare, parseMetrics, parseTimeline } from "@/lib/visual/schemas";

import { currencyCode } from "./currency";

/*
 * The three card components of an assistant's answer
 * (docs/investigations/intelligent-ui.md, section 6, example 8): a timeline,
 * key metrics and a comparison of two or three options. Same contract as the
 * chart: one JSON object, validated by `src/lib/visual/schemas.ts`, drawn as
 * text nodes with the product's own tokens, no request and no storage.
 */

const tag = (locale: Locale) => (locale === "uk" ? "uk-UA" : "en-GB");

function amount(locale: Locale, value: number, unit?: string): string {
  const currency = currencyCode(unit);
  const compact = Math.abs(value) >= 10_000 ? { notation: "compact" as const, maximumFractionDigits: 1 } : { maximumFractionDigits: 2 };
  const text = new Intl.NumberFormat(locale === "uk" ? "uk-UA" : "en-US", currency ? { style: "currency", currency, currencyDisplay: "narrowSymbol", ...compact } : compact).format(value);
  return currency || !unit ? text : `${text} ${unit}`;
}

/** Words that already compare: the card adds its own only when none stands there. */
const COMPARES = /^(vs\.?|versus|than|from|against|over|since|compared|проти|порівняно|ніж|від|щодо)(?=\s|$)/iu;
/* A Ukrainian name fits after the comparing word only in one case: these stand in it, any other is set off by a colon. */
const FITS_AFTER = /^(\S*(ого|ої|их)|позавчора|[ву]чора|торік)(?=\s|$)/iu;

/** What a metric's change is measured against, as words that say it is a comparison. */
export function comparison(against: string, t: TFunction): string {
  const words = against.trim();
  if (COMPARES.test(words)) return words;
  /* Inside a phrase a plain word begins small; a name or an abbreviation keeps its letters. */
  const [first = "", second = ""] = words;
  return t(FITS_AFTER.test(words) ? "visual.metrics.against" : "visual.metrics.againstNamed", { what: second === second.toLowerCase() && second.trim() ? first.toLowerCase() + words.slice(first.length) : words });
}

const STATE_DOT: Record<string, string> = { done: "bg-success", running: "bg-accent", failed: "bg-danger", waiting: "bg-muted" };

export function Timeline({ source, fallback }: { source: string; fallback: ReactNode }) {
  const { locale, t } = useLocale();
  const data = parseTimeline(source);
  if (!data) return fallback;
  /* An ISO date and time is shown in the reader's own time zone: the time
     alone when every event falls on one day, else with its day. Any other
     text is shown as written. */
  const instant = (at: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at) && !Number.isNaN(Date.parse(at)) ? new Date(at) : null);
  const days = new Set(data.events.map((event) => instant(event.at)?.toDateString()).filter(Boolean));
  const clock = new Intl.DateTimeFormat(tag(locale), days.size > 1 ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
  const when = (at: string) => { const date = instant(at); return date ? clock.format(date) : at; };
  const wide = days.size > 1 || data.events.some((event) => !instant(event.at) && event.at.length > 6);
  return (
    <figure data-feed-component="timeline" className="tl-fig tl-fig-card">
      {data.title ? <figcaption className="tl-fig-title">{data.title}</figcaption> : null}
      <ol className="mt-1.5">
        {data.events.map((event, index) => {
          const state = event.state ?? "done";
          return (
            <li key={index} className={`grid ${wide ? "grid-cols-[6.5rem_14px_minmax(0,1fr)]" : "grid-cols-[3.25rem_14px_minmax(0,1fr)]"} gap-x-2`}>
              <span className="pt-px tl-fig-note text-right tabular-nums">{when(event.at)}</span>
              <span aria-hidden className="relative flex justify-center">
                {/* From this dot's centre to the next one's, under both dots, so the line never breaks between rows. */}
                {index < data.events.length - 1 ? <span className="absolute -bottom-[10px] top-[10px] w-px bg-strong" /> : null}
                <span className={`relative mt-[6px] h-2 w-2 rounded-full ${STATE_DOT[state]}`} />
              </span>
              <span className="min-w-0 pb-2.5">
                <span className="tl-fig-words block">
                  {event.label}
                  {state !== "done" ? <span className="text-secondary">{` · ${t(`visual.timeline.${state}` as "visual.timeline.running")}`}</span> : null}
                </span>
                {event.note ? <span className="tl-fig-note block">{event.note}</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
    </figure>
  );
}

export function Metrics({ source, fallback }: { source: string; fallback: ReactNode }) {
  const { locale, t } = useLocale();
  const data = parseMetrics(source);
  if (!data) return fallback;
  return (
    <figure data-feed-component="metrics" className="tl-fig">
      {data.title ? <figcaption className="tl-fig-title mb-1.5">{data.title}</figcaption> : null}
      {/* Two columns on a narrow feed, where an odd last card takes the whole row; one row of equal cards from 480 px. */}
      <div className="grid grid-cols-2 gap-2 max-[479px]:[&>*:last-child:nth-child(odd)]:col-span-2 min-[480px]:grid-cols-[repeat(auto-fit,minmax(132px,1fr))]">
        {data.items.map((item, index) => {
          const delta = item.delta;
          /* The arrow says the direction and the word says against what; colour only repeats whether that is good. */
          const good = delta === undefined || delta === 0 || !item.better ? null : (delta > 0) === (item.better === "up");
          return (
            <div key={index} className="tl-fig-card">
              <div className="tl-fig-note">{item.label}</div>
              <div className="mt-0.5 text-[20px] font-semibold leading-tight">{amount(locale, item.value, item.unit)}</div>
              {delta !== undefined ? (
                <div className="tl-fig-note mt-0.5">
                  <span className={good === null ? "text-secondary" : good ? "text-success" : "text-danger"}>
                    {delta === 0 ? t("visual.metrics.same") : `${delta > 0 ? "↑" : "↓"} ${amount(locale, Math.abs(delta), item.deltaUnit)}`}
                  </span>
                  {item.against ? ` ${comparison(item.against, t)}` : ""}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </figure>
  );
}

export function Compare({ source, fallback }: { source: string; fallback: ReactNode }) {
  const { t } = useLocale();
  const data = parseCompare(source);
  if (!data) return fallback;
  return (
    <figure data-feed-component="compare" className="tl-fig">
      {data.title ? <figcaption className="tl-fig-title mb-1.5">{data.title}</figcaption> : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
        {data.options.map((option, index) => (
          <section key={index} className="tl-fig-card" data-recommended={option.recommended ? "" : undefined}>
            <h4 className="tl-fig-title flex flex-wrap items-baseline gap-x-2">
              <span className="[overflow-wrap:anywhere]">{option.name}</span>
              {option.recommended ? <span className="text-ui text-accent">{t("visual.compare.recommended")}</span> : null}
            </h4>
            <dl className="mt-1.5 grid grid-cols-[max-content_minmax(0,1fr)] tl-fig-words gap-x-3 gap-y-1">
              {data.rows.map((row, at) => (
                <div key={at} className="contents">
                  <dt className="text-secondary">{row}</dt>
                  <dd className="[overflow-wrap:anywhere]">{option.values[at]}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </figure>
  );
}
