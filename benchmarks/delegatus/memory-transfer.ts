/** Descriptive, paired memory results for a verified offline benchmark ledger.
 * No launch, curation, or access to the installation's live memory. */
import { reportRun } from './run';
import design from './pilot-manifest.json';
import { assert } from './score';

type Report = ReturnType<typeof reportRun>;
type Solver = Report['solvers'][number];
type Outcome = boolean | null;
type Pair = { reset: Outcome; accumulated: Outcome };

/** Positive differences favor the accumulated memory arm. Keep every intended
 * pair in the denominator, including cases missing in only one arm. */
export function pairedEndpoints(pairs: Pair[]) {
  let helped = 0, hurt = 0, bothPassed = 0, bothFailed = 0, unknown = 0;
  let low = 0, high = 0;
  for (const { reset, accumulated } of pairs) {
    if (reset === null || accumulated === null) unknown++;
    else if (accumulated && !reset) helped++;
    else if (reset && !accumulated) hurt++;
    else if (reset) bothPassed++;
    else bothFailed++;
    low += Number(accumulated ?? false) - Number(reset ?? true);
    high += Number(accumulated ?? true) - Number(reset ?? false);
  }
  const intended = pairs.length;
  return { intended, helped, hurt, bothPassed, bothFailed, unknown,
    differencePoints: intended && !unknown ? 100 * (helped - hurt) / intended : null,
    // The endpoints assign unknown outcomes pessimistically and optimistically.
    missingDataBoundsPoints: intended ? [100 * low / intended, 100 * high / intended] : null };
}

type Arm = ReturnType<typeof readArm>;

function readArm(report: Report, solver: Solver) {
  const source = report.rows.find(row => row.id === solver.cell.id);
  const entry = source?.evidence.find(row => row.kind === 'solver');
  const obs = entry?.kind === 'solver' ? entry.observation : undefined;
  const m = solver.metrics;
  const usable = obs?.status === 'delivered' && obs.invalid === false && !!obs.terminalReceipt && !!obs.cleanupReceipt;
  const end = usable && obs.final?.valid && obs.final.timely;
  const known = (checks: Record<string, string>) => Object.values(checks).every(value => value === 'pass' || value === 'fail')
    && Object.keys(checks).length === Object.values(m.first.groups).reduce((n, group) => n + group.expected, 0);
  const complete = end && known(obs.final!.checks) && obs.first?.valid && obs.first.timely && report.calibration === true && m.judgments.length === 2
    && m.ratings.every(rating => rating !== null) && !m.dispute && !!m.resources && !!obs.workflow;
  const rate = solver.rates.primary;
  return {
    first: usable && obs.first?.valid && obs.first.timely && known(obs.first.checks) ? m.firstFunctionalAccepted : null,
    accepted: complete ? m.fullyAccepted : null,
    autonomous: complete && m.human ? m.autonomousAccepted : null,
    criticalEscapes: end ? m.escapes?.critical ?? null : null,
    correctiveMinutes: end ? m.correctiveMinutes : null,
    fixRounds: end ? m.fixRounds : null,
    humanEvents: end ? m.human?.length ?? null : null,
    activeSeconds: end ? m.resources?.activeSeconds ?? null : null,
    units: end ? m.resources?.units ?? null : null,
    violations: { applicable: rate.denominator, observed: usable ? rate.numerator : 0,
      unknown: usable ? rate.unknown : rate.denominator },
  };
}

type Transfer = { task: string; sequence: string; kind: 'near' | 'far'; reset: Arm; accumulated: Arm };
function summary(rows: Transfer[]) {
  const compare = (key: 'first' | 'accepted' | 'autonomous') =>
    pairedEndpoints(rows.map(row => ({ reset: row.reset[key], accumulated: row.accumulated[key] })));
  const differences = (key: 'criticalEscapes' | 'correctiveMinutes' | 'fixRounds' | 'humanEvents' | 'activeSeconds' | 'units') => {
    const values = rows.flatMap(row => {
      const a = row.reset[key], b = row.accumulated[key];
      return a === null || b === null ? [] : [b - a];
    });
    return { measured: values.length, missing: rows.length - values.length,
      totalChange: values.length ? values.reduce((a, b) => a + b, 0) : null };
  };
  const violations = (arm: 'reset' | 'accumulated') => {
    const values = rows.map(row => row[arm].violations);
    const total = (key: keyof Arm['violations']) => values.reduce((a, b) => a + b[key], 0);
    const known = total('observed'), missing = total('unknown'), n = total('applicable');
    return { applicable: n, knownViolations: known, unknown: missing,
      rateBounds: n ? [known / n, (known + missing) / n] : null };
  };
  return { tasks: rows.length, independentSequences: new Set(rows.map(row => row.sequence)).size,
    first: compare('first'), accepted: compare('accepted'), autonomous: compare('autonomous'),
    violations: { reset: violations('reset'), accumulated: violations('accumulated') },
    criticalEscapes: differences('criticalEscapes'),
    newCriticalRegressions: rows.filter(row => row.accumulated.criticalEscapes !== null
      && row.reset.criticalEscapes !== null && row.accumulated.criticalEscapes > row.reset.criticalEscapes).map(row => row.task),
    humanEvents: differences('humanEvents'), correctiveMinutes: differences('correctiveMinutes'),
    fixRounds: differences('fixRounds'), units: differences('units'), activeSeconds: differences('activeSeconds') };
}

export function transferReport(report: Report) {
  const pairs: Transfer[] = [];
  for (const sequence of design.memorySequences) {
    const pack = design.curationCells.find(c => c.memoryOutput === sequence.freezeAfter);
    const snapshot = report.rows.find(row => row.id === pack?.id)?.evidence.find(e => e.kind === 'curator');
    for (const task of sequence.evaluateSameFrozenSnapshotOn) {
      const get = (arm: 'MR' | 'MA') => {
        const hits = report.solvers.filter(({ cell }) => cell.phase === 'M' && cell.sequence === sequence.id
          && cell.task === task && cell.arm === arm);
        assert(hits.length === 1, 'Missing or duplicate memory cell');
        return hits[0];
      };
      const left = get('MR'), right = get('MA');
      const kind = left.cell.kind;
      assert((kind === 'near' || kind === 'far') && kind === right.cell.kind && left.cell.memory === 'empty'
        && right.cell.memory === sequence.freezeAfter, 'Mismatched transfer assignment');
      if (report.rows.some(row => row.id === right.cell.id && row.status === 'delivered')) {
        assert(snapshot?.kind === 'curator' && snapshot.status === 'completed' && snapshot.packDigest, 'Missing frozen snapshot');
      }
      pairs.push({ task, sequence: sequence.id, kind,
        reset: readArm(report, left), accumulated: readArm(report, right) });
    }
  }
  return { classification: report.classification, performanceResults: null, comparison: 'frozen accumulation versus reset',
    overall: summary(pairs), near: summary(pairs.filter(row => row.kind === 'near')),
    far: summary(pairs.filter(row => row.kind === 'far')),
    bySequence: design.memorySequences.map(s => ({ sequence: s.id, ...summary(pairs.filter(r => r.sequence === s.id)) })),
    pairs };
}

if (import.meta.main) {
  const directory = process.argv[2];
  if (!directory || process.argv.length !== 3) throw new Error('Expected the directory of a sealed benchmark run');
  console.log(JSON.stringify(transferReport(reportRun(directory)), null, 2));
}
