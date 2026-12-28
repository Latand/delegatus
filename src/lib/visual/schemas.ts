import { z } from "zod";

/*
 * The schemas of the JSON components an assistant's answer may hold
 * (docs/investigations/intelligent-ui.md, section 3, "Charts and the later
 * JSON components" and "Limits"). Pure and importable on the server: the feed
 * draws what they accept, and the `show_visual` tool (`tool.ts`) answers with
 * what they refuse. A body that fails one is shown as its source.
 */

export const CHART_LIMITS = {
  sourceBytes: 16 * 1024,
  series: 8,
  pointsPerSeries: 400,
  pointsPerChart: 2000,
  stringChars: 120,
  magnitude: 1e15,
} as const;

const label = z.string().max(CHART_LIMITS.stringChars);
const value = z.number().refine((n) => Number.isFinite(n) && Math.abs(n) <= CHART_LIMITS.magnitude);

const categorical = z.object({
  type: z.enum(["line", "bar", "area"]),
  title: label.optional(),
  unit: label.optional(),
  stacked: z.boolean().optional(),
  x: z.array(label).min(1).max(CHART_LIMITS.pointsPerSeries),
  series: z.array(z.object({ name: label, data: z.array(value).min(1).max(CHART_LIMITS.pointsPerSeries) })).min(1).max(CHART_LIMITS.series),
});

const scatter = z.object({
  type: z.literal("scatter"),
  title: label.optional(),
  unit: label.optional(),
  xUnit: label.optional(),
  xLabel: label.optional(),
  yLabel: label.optional(),
  series: z.array(z.object({ name: label, data: z.array(z.tuple([value, value])).min(1).max(CHART_LIMITS.pointsPerSeries) })).min(1).max(CHART_LIMITS.series),
});

export const chartSchema = z.discriminatedUnion("type", [categorical, scatter]);

export type CategoricalChart = z.infer<typeof categorical>;
export type ScatterChart = z.infer<typeof scatter>;
export type ChartSpec = CategoricalChart | ScatterChart;

export type ChartRefusal = "too-large" | "not-json" | "schema" | "length" | "points";

export function parseChart(source: string): { ok: true; chart: ChartSpec } | { ok: false; reason: ChartRefusal } {
  if (new TextEncoder().encode(source).length > CHART_LIMITS.sourceBytes) return { ok: false, reason: "too-large" };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { ok: false, reason: "not-json" };
  }
  const parsed = chartSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "schema" };
  const fault = chartFault(parsed.data);
  return fault ? { ok: false, reason: fault.reason } : { ok: true, chart: parsed.data };
}

/** What the fields say together that no one field shows: a count that does not fit the others. */
export function chartFault(chart: ChartSpec): { reason: "length" | "points"; text: string } | null {
  let points = 0;
  for (const [index, series] of chart.series.entries()) {
    points += series.data.length;
    if (chart.type !== "scatter" && series.data.length !== chart.x.length) {
      return { reason: "length", text: `series[${index}].data has ${series.data.length} values, x has ${chart.x.length}` };
    }
  }
  return points > CHART_LIMITS.pointsPerChart
    ? { reason: "points", text: `series hold ${points} points, at most ${CHART_LIMITS.pointsPerChart}` } : null;
}

/** Each option carries one value per row. */
export function compareFault(data: CompareSpec): string | null {
  const index = data.options.findIndex((option) => option.values.length !== data.rows.length);
  return index < 0 ? null : `options[${index}].values has ${data.options[index]!.values.length} values, rows has ${data.rows.length}`;
}

/* ---------- timeline, key metrics, comparison ---------- */

const finite = value;

export const timelineSchema = z.object({
  title: label.optional(),
  events: z.array(z.object({
    at: label,
    label,
    note: label.optional(),
    state: z.enum(["done", "running", "failed", "waiting"]).optional(),
  })).min(1).max(40),
});

export const metricsSchema = z.object({
  title: label.optional(),
  items: z.array(z.object({
    label,
    value: finite,
    unit: label.optional(),
    delta: finite.optional(),
    deltaUnit: label.optional(),
    against: label.optional(),
    better: z.enum(["up", "down"]).optional(),
  })).min(1).max(6),
});

export const compareSchema = z.object({
  title: label.optional(),
  rows: z.array(label).min(1).max(8),
  options: z.array(z.object({
    name: label,
    recommended: z.boolean().optional(),
    values: z.array(label).min(1).max(8),
  })).min(2).max(3),
});

/** A table the `show_visual` tool shows; in an answer's text it is a pipe table. */
export const tableSchema = z.object({
  columns: z.array(label).min(1).max(12),
  rows: z.array(z.array(z.union([label, finite], "expected string or number")).min(1).max(12)).min(1).max(100),
});

export function tableFault(data: z.infer<typeof tableSchema>): string | null {
  const index = data.rows.findIndex((row) => row.length !== data.columns.length);
  return index < 0 ? null : `rows[${index}] has ${data.rows[index]!.length} cells, columns has ${data.columns.length}`;
}

function parseCard<T>(schema: z.ZodType<T>, source: string): T | null {
  if (new TextEncoder().encode(source).length > CHART_LIMITS.sourceBytes) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(source));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type TimelineSpec = z.infer<typeof timelineSchema>;
export type MetricsSpec = z.infer<typeof metricsSchema>;
export type CompareSpec = z.infer<typeof compareSchema>;

export const parseTimeline = (source: string): TimelineSpec | null => parseCard(timelineSchema, source);
export const parseMetrics = (source: string): MetricsSpec | null => parseCard(metricsSchema, source);
export function parseCompare(source: string): CompareSpec | null {
  const data = parseCard(compareSchema, source);
  return data && !compareFault(data) ? data : null;
}
