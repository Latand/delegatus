import { expect, test } from 'bun:test';
import { confirmProposal, selectForConfirmation, type PolicyRound } from './memory-loss';

const result = (repeated: boolean | null, criticalEscapes: number | null = 0, withinBudget: boolean | null = true) =>
  ({ repeated, criticalEscapes, withinBudget });
const pair = (task: string, errorClass: string, a: boolean | null, b: boolean | null) => ({
  task, errorClass, outcomes: { current: result(a), candidate: result(b) },
});
const round = (task = 'new'): PolicyRound => ({
  incumbent: 'current', candidates: ['candidate'], priorFailures: { scope: ['old'] },
  assignments: [pair(task, 'scope', true, false)],
});

test('count repeated mistakes only on assigned new opportunities and weight classes by fixed earlier failures', () => {
  const study = round();
  study.priorFailures = { scope: ['old'], retry: ['a', 'b', 'c', 'd'] };
  study.assignments = [
    ...Array.from({length: 12}, (_, n) => pair('new-' + n, 'scope', true, false)),
    pair('different', 'retry', false, true),
  ];
  const report = selectForConfirmation(study);
  expect(report.proposed).toBeNull();
  expect(report.comparisons[0]).toMatchObject({ control: { value: 0.25 }, candidate: { value: 0.75 },
    helped: 12, hurt: 1, gain: -0.5, status: 'no-observed-gain' });
  study.assignments.reverse();
  expect(selectForConfirmation(study)).toEqual(report);
});

test('unknown outcomes retain their weight and an untested class cannot be dropped', () => {
  const study = round();
  study.assignments.push(pair('missing', 'scope', true, null));
  expect(selectForConfirmation(study).comparisons[0]).toMatchObject({ candidate: { value: null },
    missing: 1, gainBounds: [0.5, 1], status: 'incomplete' });
  study.assignments.pop();
  study.priorFailures.unseen = ['older'];
  expect(selectForConfirmation(study).proposed).toBeNull();
  expect(selectForConfirmation(study).comparisons[0].gainBounds).toEqual([0, 1]);
});

test('a critical regression or an invalid budget blocks a lower loss', () => {
  const study = round();
  for (const [observation, status] of [
    [result(false, 1), 'critical-regression'], [result(false, null), 'incomplete'],
    [result(false, 0, false), 'budget-exceeded'], [result(false, 0, null), 'incomplete'],
  ] as const) {
    study.assignments[0].outcomes.candidate = observation;
    const report = selectForConfirmation(study);
    expect(report.proposed).toBeNull();
    expect(report.comparisons[0].status).toBe(status);
  }
});

test('a tie, unmatched arms, prior tasks, repeated observations and changed weights cannot produce a winner', () => {
  const study = round();
  study.candidates.push('alternate');
  expect(() => selectForConfirmation(study)).toThrow('Unmatched');
  study.assignments[0].outcomes.alternate = result(false);
  expect(selectForConfirmation(study).proposed).toBeNull();
  expect(() => selectForConfirmation(round('old'))).toThrow('training');
  study.assignments.push(study.assignments[0]);
  expect(() => selectForConfirmation(study)).toThrow('Repeated');
  const modified = round('fresh');
  modified.priorFailures.scope.push('different-prior');
  expect(() => confirmProposal(round(), modified)).toThrow('Changed class history');
});

test('a development winner may lose on new tasks', () => {
  const dev = round('dev'), check = round('fresh');
  check.assignments = [pair('fresh', 'scope', false, true)];
  const report = confirmProposal(dev, check);
  expect(report.nomination.proposed).toBe('candidate');
  expect(report.confirmation.gain).toBe(-1);
  check.assignments[0].task = 'dev';
  expect(() => confirmProposal(dev, check)).toThrow('development task');
  check.candidates = ['other'];
  expect(() => confirmProposal(dev, check)).toThrow('nominated policy');
});
