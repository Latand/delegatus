/** Offline comparison on a common registry of known mistakes. An opportunity
 * must be labelled before the paired outcomes are inspected. This module
 * reads no live memory and has no write path back to the curator. */
import { readFileSync } from 'node:fs';
import { assert } from './score';

type Observation = {
  /** False requires an independent check that the mistake was avoided. */
  repeated: boolean | null;
  criticalEscapes: number | null;
  withinBudget: boolean | null;
};
type Opportunity = {
  task: string;
  errorClass: string;
  outcomes: Record<string, Observation>;
};
export type PolicyRound = {
  incumbent: string;
  candidates: string[];
  /** Common support set. Each class names distinct earlier tasks where the
   * error was verified, before any policy knows the evaluation tasks. */
  priorFailures: Record<string, string[]>;
  assignments: Opportunity[];
};

const label = (v: unknown): v is string => typeof v === 'string' && v.trim() === v && v.length > 0;
const outcome = (v: unknown) => v === null || typeof v === 'boolean';
function validate(input: PolicyRound) {
  const policies = [input.incumbent, ...input.candidates];
  assert(input.candidates.length && policies.every(label) && new Set(policies).size === policies.length, 'Invalid policy roster');
  const tasks = new Set<string>(), groups = new Map<string, Opportunity[]>();
  for (const [key, earlier] of Object.entries(input.priorFailures)) {
    assert(label(key) && Array.isArray(earlier) && earlier.length && earlier.every(label)
      && new Set(earlier).size === earlier.length, 'Every class needs distinct verified earlier failures');
    groups.set(key, []);
  }
  const prior = new Set(Object.values(input.priorFailures).flat());
  assert(groups.size && input.assignments.length, 'Missing error classes or assigned opportunities');
  for (const row of input.assignments) {
    const id = JSON.stringify([row.task, row.errorClass]);
    assert(label(row.task) && !prior.has(row.task) && !tasks.has(id) && groups.has(row.errorClass), 'Repeated, training or unknown opportunity');
    tasks.add(id);
    assert(Object.keys(row.outcomes).length === policies.length && policies.every(p => Object.hasOwn(row.outcomes, p)), 'Unmatched policy assignments');
    for (const value of Object.values(row.outcomes)) {
      assert(value && outcome(value.repeated) && outcome(value.withinBudget)
        && (value.criticalEscapes === null || Number.isSafeInteger(value.criticalEscapes) && value.criticalEscapes >= 0), 'Invalid outcome');
    }
    groups.get(row.errorClass)!.push(row);
  }
  return groups;
}

function compare(input: PolicyRound, groups: Map<string, Opportunity[]>, candidate: string) {
  let helped = 0, hurt = 0, bothAvoided = 0, bothRepeated = 0, missing = 0;
  let unknownSafety = 0, budgetFailures = 0;
  const regressions = new Set<string>();
  const classes = [...groups].map(([errorClass, rows]) => {
    const earlier = input.priorFailures[errorClass].length;
    const weight = 1 + Math.log2(earlier);
    const rate = (arm: string) => {
      const n = rows.length;
      const errors = rows.filter(r => r.outcomes[arm].repeated === true).length;
      const unknown = rows.filter(r => r.outcomes[arm].repeated === null).length;
      return { errors, unknown, lower: n ? errors / n : 0, upper: n ? (errors + unknown) / n : 1 };
    };
    for (const row of rows) {
      const a = row.outcomes[input.incumbent], b = row.outcomes[candidate];
      if (a.criticalEscapes === null || b.criticalEscapes === null || a.withinBudget === null || b.withinBudget === null) unknownSafety++;
      if (a.criticalEscapes !== null && b.criticalEscapes !== null && b.criticalEscapes > a.criticalEscapes) regressions.add(row.task);
      if (a.withinBudget === false || b.withinBudget === false) budgetFailures++;
      if (a.repeated === null || b.repeated === null) missing++;
      else if (a.repeated && !b.repeated) helped++;
      else if (!a.repeated && b.repeated) hurt++;
      else if (a.repeated) bothRepeated++;
      else bothAvoided++;
    }
    return { errorClass, earlier, weight, opportunities: rows.length, control: rate(input.incumbent), candidate: rate(candidate) };
  });
  const total = classes.reduce((sum, c) => sum + c.weight, 0);
  const loss = (arm: 'control' | 'candidate') => {
    const edge = (bound: 'lower' | 'upper') => classes.reduce((s, c) => s + c.weight * c[arm][bound], 0) / total;
    const lower = edge('lower'), upper = edge('upper');
    return { value: lower === upper ? lower : null, lower, upper };
  };
  const control = loss('control'), proposed = loss('candidate');
  const gain = control.value === null || proposed.value === null ? null : control.value - proposed.value;
  return {
    id: candidate, classes, control, candidate: proposed, helped, hurt, bothAvoided, bothRepeated, missing,
    criticalRegressions: [...regressions], unknownSafety, budgetFailures, gain,
    // Bounds from missing observations. No independence or confidence claim.
    gainBounds: [control.lower - proposed.upper, control.upper - proposed.lower],
    status: regressions.size ? 'critical-regression' : budgetFailures ? 'budget-exceeded'
      : gain === null || missing || unknownSafety ? 'incomplete'
      : gain > 0 ? 'lower-observed-loss' : 'no-observed-gain',
  };
}

/** A tie or incomplete comparison gives no unique development winner. */
export function selectForConfirmation(input: PolicyRound) {
  const groups = validate(input);
  const comparisons = input.candidates.map(candidate => compare(input, groups, candidate));
  const eligible = comparisons.filter(r => r.status === 'lower-observed-loss').sort((a, b) => b.gain! - a.gain!);
  const unique = eligible.length === 1 || eligible.length > 1 && eligible[0].gain! - eligible[1].gain! > 1e-12;
  return { incumbent: input.incumbent, comparisons, proposed: unique ? eligible[0].id : null };
}

/** Reuse the same weights on fresh tasks. Confirmation cannot pick a runner-up. */
export function confirmProposal(development: PolicyRound, confirmation: PolicyRound) {
  const nomination = selectForConfirmation(development);
  assert(nomination.proposed && development.incumbent === confirmation.incumbent
    && confirmation.candidates.length === 1 && confirmation.candidates[0] === nomination.proposed,
  'Confirmation must use the nominated policy and the original incumbent');
  const prior = (round: PolicyRound) => JSON.stringify(Object.keys(round.priorFailures).sort()
    .map(key => [key, [...round.priorFailures[key]].sort()]));
  assert(prior(development) === prior(confirmation), 'Changed class history');
  const seen = new Set(development.assignments.map(t => t.task));
  assert(!confirmation.assignments.some(t => seen.has(t.task)), 'A development task entered confirmation');
  const [result] = selectForConfirmation(confirmation).comparisons;
  return { nomination, confirmation: result };
}

if (import.meta.main) {
  const [development, confirmation, extra] = process.argv.slice(2);
  assert(development && !extra, 'Expected development.json and optionally confirmation.json');
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as PolicyRound;
  const input = read(development);
  console.log(JSON.stringify(confirmation ? confirmProposal(input, read(confirmation)) : selectForConfirmation(input), null, 2));
}
