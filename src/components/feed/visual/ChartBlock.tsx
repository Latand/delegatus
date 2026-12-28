"use client";

import { useMemo, type ReactNode } from "react";

import { Chart } from "./Chart";
import { parseChart } from "./chartModel";
import type { ComponentFailure } from "@/lib/visual/componentSpans";

/** A `chart` block: parsed and validated once per source, then drawn, or shown as its source with the reason. */
export default function ChartBlock({ source, failed }: { source: string; failed: (cause: ComponentFailure) => ReactNode }) {
  const parsed = useMemo(() => parseChart(source), [source]);
  if (!parsed.ok) return failed(parsed.reason === "too-large" || parsed.reason === "points" ? "too-large" : "invalid");
  return <Chart chart={parsed.chart} fallback={failed("invalid")} />;
}
