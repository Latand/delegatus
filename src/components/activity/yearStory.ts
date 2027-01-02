import type { Year } from "@/lib/activity/year";
import { ENGINE_MODELS } from "@/lib/agent/models";
import type { Locale, TFunction } from "@/lib/i18n";

const HOUR = 3_600_000;
const catalogue = (["claude", "codex"] as const).flatMap(engine =>
  ENGINE_MODELS[engine].filter(m => /\d/.test(m.id)).map(m => ({ engine, label: m.label, model: m.id })));

type Kind = "fleet" | "streak" | "night" | "marathon" | "derby" | "model" | "ocean" | "cache" | "wild" | "peak";
export type Chart =
  | { kind: "columns"; values: number[]; upper?: number[]; highlight?: number; labels?: string[]; axis?: { start: string; date: string; end: string } }
  | { kind: "calendar"; count: number }
  | { kind: "ring" | "arc" | "split" | "bar"; fraction: number }
  | { kind: "ruler"; minutes: number; from: string; to: string };
export type Beat = {
  kind: Kind; title: string; line: string; hero: string; chart: Chart; partial: boolean;
  caption?: string; model?: typeof catalogue[number]; full?: string; tile?: string; tileLabel?: string;
};

// Round a pair together, keeping either nonempty side visible at the edges.
function shares(n: number, total: number, locale: Locale) {
  const scale = 100;
  const left = Math.round(n / total * scale);
  const label = (v: number) => v.toLocaleString(locale);
  if (left === 0 && n) return ["<" + label(1), ">" + label(scale - 1)] as const;
  if (left === scale && n < total) return [">" + label(scale - 1), "<" + label(1)] as const;
  return [label(left), label(scale - left)] as const;
}

export function yearStory(year: Year, locale: Locale, t: TFunction) {
  const { fleet: f, usage: u, through } = year;
  const number = (n: number) => n.toLocaleString(locale);
  const date = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString(locale, { day: "numeric", month: "short", timeZone: "UTC" });
  const january = Date.parse(through.slice(0, 4) + "-01-01T00:00:00Z");
  const day = (i: number) => date(new Date(january + i * 86400000).toISOString().slice(0, 10));
  const monthLabels = Array.from({ length: Number(through.slice(5, 7)) }, (_, i) =>
    new Date(Date.UTC(2000, i, 1)).toLocaleDateString(locale, { month: "narrow", timeZone: "UTC" }));
  const monthly = (values: number[], upper?: number[], highlight?: number): Chart => {
    const active = values.flatMap((v, i) => v || upper?.[i] ? [i] : []);
    if (active.length !== 1) return { kind: "columns", values, upper, highlight, labels: monthLabels };
    const i = active[0]!;
    const month = new Date(Date.UTC(2000, i, 1)).toLocaleDateString(locale, { month: "long", timeZone: "UTC" });
    return { kind: "columns", values: [values[i]!], upper: upper && [upper[i]!], labels: [month] };
  };
  const time = (d: string) => new Date(d + "Z").toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC", hourCycle: "h23" });
  const hours = (ms: number) => {
    const n = ms / HOUR;
    const digits = n >= 0.1 ? 1 : Math.ceil(-Math.log10(n));
    const count = +n.toFixed(digits);
    return { count, hours: count.toLocaleString(locale, { maximumFractionDigits: digits }) };
  };
  const cards: Beat[] = [];
  const add = (kind: Kind, line: string, hero: string, chart: Chart, extra: Partial<Beat> = {}) => {
    const token = ["derby", "model", "ocean", "cache"].includes(kind);
    cards.push({ kind, title: t(`year.${kind}`), line, hero, chart, partial: year.partial || !!(token ? u : f)?.partial, ...extra });
  };
  if (f && f.total >= HOUR) add("fleet", t("year.hours", hours(f.total)), hours(f.total).hours,
    monthly(f.monthly));
  if (f?.streak) {
    const { length, start } = f.streak;
    const days = t("year.days", { count: length });
    add("streak", t("year.run", { days }), days, { kind: "calendar", count: length },
      { caption: t("activity.fig.agents") + " · " + day(start) + " – " + day(start + length - 1) });
  }
  if (f && f.night >= HOUR) add("night", t("year.shift", hours(f.night)), hours(f.night).hours,
    { kind: "ring", fraction: f.night / f.total }, { caption: t("year.nightShare", { nightPct: shares(f.night, f.total, locale)[0] }) });
  if (f?.marathon) {
    const { ms, from, to, offsets } = f.marathon;
    const minutes = Math.floor(ms / 60000);
    const unit = (value: number, unit: string) => value.toLocaleString(locale, { style: "unit", unit, unitDisplay: "short" });
    const duration = [minutes >= 60 && unit(Math.floor(minutes / 60), "hour"), minutes % 60 && unit(minutes % 60, "minute")].filter(Boolean).join(" ");
    const crossesDate = from.slice(0, 10) !== to.slice(0, 10);
    const stamp = (d: string, offset?: string) => (crossesDate ? date(d.slice(0, 10)) + " " : "")
      + d.slice(11, 16) + (offset ? "\u00a0" + offset : "");
    add("marathon", t("year.turn", { duration }), duration,
      { kind: "ruler", minutes, from: stamp(from, offsets?.from), to: stamp(to, offsets?.to) });
  }
  if (u?.derby) {
    const [claudePct, codexPct] = shares(u.derby.claude, u.total, locale);
    add("derby", t("year.race", { claudePct, codexPct }), "", { kind: "split", fraction: u.derby.claude / u.total }, { caption: t("activity.tokens.figure") });
  }
  const model = catalogue.find(m => m.label === u?.model?.label);
  if (model && u?.model) {
    const [sharePct] = shares(u.model.best, u.model.requests, locale);
    add("model", t("year.requests", { model: model.label, sharePct }), model.label, { kind: "bar", fraction: u.model.best / u.model.requests },
      { model, tile: t("year.top", { model: model.label }) });
  }
  if (u?.total) {
    const totalCompact = u.total.toLocaleString(locale, { notation: "compact", maximumSignificantDigits: 3 });
    add("ocean", t("year.tokens", { totalCompact }), totalCompact, monthly(u.input, u.output),
      { full: t("year.tokens", { totalCompact: number(u.total) }),
        tile: t("activity.tokens.figure") + " · " + totalCompact,
        tileLabel: t("activity.tokens.figure") + " · " + number(u.total) });
  }
  if (u?.cache && u.incoming) {
    const [cachePct] = shares(u.cache, u.incoming, locale);
    add("cache", t("year.remember", { cachePct }), cachePct + "%", { kind: "arc", fraction: u.cache / u.incoming }, { tile: t("year.cached", { cachePct }) });
  }
  if (f && f.busiest !== null) {
    const { count, hours: agentHours } = hours(f.daily[f.busiest]!);
    add("wild", t("year.packed", { date: day(f.busiest), agentHours, count }), agentHours, {
      kind: "columns", values: f.daily, highlight: f.busiest,
      axis: { start: day(0), date: day(f.busiest), end: date(through) },
    });
  }
  if (f?.peak) {
    const { agents: count, at } = f.peak;
    const agents = t("activity.project.agents", { count });
    add("peak", t("year.parallel", { agents }), agents, monthly(f.peaks, undefined, Number(at.slice(5, 7)) - 1),
      { caption: t("year.firstReached", { date: date(at.slice(0, 10)) }) + " · " + time(at), tile: t("year.atOnce", { agents }) });
  }
  const earned = f && f.night >= HOUR && f.total >= HOUR && f.night / f.total >= 0.35;
  const order: Kind[] = ["fleet", "peak", "cache", "model", "streak", "ocean", "wild", "marathon", "derby", "night"];
  const tiles = order.flatMap(kind => cards.filter(c => c.kind === kind && !(earned && kind === "night"))).slice(0, 3);
  const plot = cards.find(c => c.kind === "fleet") ?? cards.find(c => c.kind === "ocean") ?? cards[0];
  // The portrait has no split legend. Show total tokens in a single series.
  const chart = plot?.kind === "ocean" && u ? monthly(u.input.map((n, i) => n + u.output[i]!))
    : plot?.kind === "wild" && f ? monthly(f.monthly) : plot?.chart;
  const measure = chart?.kind === "columns" && chart.labels && chart.labels.length > 1
    ? t(plot.kind === "peak" ? "year.monthlyPeak" : plot.kind === "ocean" ? "year.monthlyTokens" : "year.monthlyHours")
    : "";
  const portrait = {
    heading: t("year.heading", { year: through.slice(0, 4) }),
    scope: t("year.scope"), through: t("year.through", { date: date(through) }),
    partial: cards.some(c => c.partial) ? t("year.partial") : "",
    award: earned ? [t("year.archetype"), t("year.admiral"), t("year.reason", { nightPct: shares(f.night, f.total, locale)[0] })] : [],
    tiles: tiles.map(c => ({ hero: c.hero, text: c.tile ?? c.line, label: c.tileLabel ?? c.tile ?? c.line })),
    chart, measure,
  };
  return { cards, portrait };
}
export type Portrait = ReturnType<typeof yearStory>["portrait"];
