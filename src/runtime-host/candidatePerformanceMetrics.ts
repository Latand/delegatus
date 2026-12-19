export type CandidateBreachKind = "scenario" | "state" | "deadline" | "measurement";
export interface CandidateBreach { kind: CandidateBreachKind; text: string }

export function addCandidateBreach(
  breaches: string[], kinds: CandidateBreach[] | undefined, kind: CandidateBreachKind, text: string,
): void {
  breaches.push(text);
  kinds?.push({ kind, text });
}

const PERCEPTIBLE_STEP_MS = { interaction: 100, wait: 1_000, transition: 5_000 } as const;
export interface CandidateTiming {
  label: string;
  warningLabel?: string;
  value: number;
  line: number;
  step: keyof typeof PERCEPTIBLE_STEP_MS;
}
export type CandidateTimingVector = Record<string, number>;
export const CANDIDATE_CONFIRMATION_PAIRS = 3;
// Local measurements allow one extra pair when a measurement is spoiled.
export const MAX_REHEARSAL_ATTEMPTS = CANDIDATE_CONFIRMATION_PAIRS + 1;
export interface CandidateTimingPair { base: CandidateTimingVector; candidate: CandidateTimingVector }
export interface CandidateTimingChange {
  metric: string;
  class: CandidateTiming["step"];
  base: number | null;
  candidate: number;
  ratio: number | null;
  increase: number | null;
}

export function candidateTimingWarning({ label, warningLabel, value, line }: CandidateTiming): string | null {
  return value > line ? `${warningLabel ?? label} ${value}ms exceeds ${line}ms` : null;
}

export function candidateTimingVector(metrics: readonly CandidateTiming[]): CandidateTimingVector {
  return Object.fromEntries(metrics.map(({ label, value }) => [label, value]));
}

export function candidateTimingComparison(
  metrics: readonly CandidateTiming[],
  base: CandidateTimingVector | null,
  pairs: readonly CandidateTimingPair[] = [],
): { flags: CandidateTimingChange[]; regressions: CandidateTimingChange[]; notes: CandidateTimingChange[] } {
  const flags: CandidateTimingChange[] = [];
  const regressions: CandidateTimingChange[] = [];
  const notes: CandidateTimingChange[] = [];
  for (const metric of metrics) {
    const previous = base?.[metric.label];
    const isFlag = (before: number | undefined, after: number | undefined) =>
      before !== undefined && after !== undefined
      && after - before >= PERCEPTIBLE_STEP_MS[metric.step]
      && after >= 2 * before;
    const observation = {
      metric: metric.label,
      class: metric.step,
      base: previous ?? null,
      candidate: metric.value,
      ratio: previous ? metric.value / previous : null,
      increase: previous === undefined ? null : metric.value - previous,
    };
    if (isFlag(previous, metric.value)) {
      flags.push(observation);
      // With three paired ratios, two perceptible doublings put the median at or above 2×.
      const reproduced = pairs.filter(pair => isFlag(pair.base[metric.label], pair.candidate[metric.label]));
      if (pairs.length === CANDIDATE_CONFIRMATION_PAIRS && reproduced.length > pairs.length / 2) {
        regressions.push(observation);
        continue;
      }
    }
    if (previous === undefined || metric.value > previous || metric.value > metric.line) notes.push(observation);
  }
  return { flags, regressions, notes };
}
