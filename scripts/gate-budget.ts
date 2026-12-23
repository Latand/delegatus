import type { Step } from "./gate-plan";
import { cacheDirectory, GateCache } from "./gate-cache";
import { comparisonFileWorkers, nestedComparisonFile } from "./gate-test-slots";
import { DEADLINE_RETRY_PUBLICATION_PUSH_MS, PUBLICATION_PACK_MARGIN_MS } from "../src/lib/pipelines/gateBudget";

/** The comparator prints the wall time of every head file it finished, here
 * and on the test machine alike. The hook keeps those times beside its other
 * caches, so the next push that selects a file knows what it took. */
interface TestDuration { ms: number; at: string }
type TestDurations = Record<string, TestDuration>;
/** Where a step's files run. The machines differ in speed, so a time counts
 * only for a push that runs the step in the same place. */
export type ExecutionPlace = "this machine" | "test machine";
export const DURATION_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** A file gets five minutes, and ten when it is retried whole. */
const DURATION_MAX_MS = 10 * 60_000;
const DURATION_CLOCK_SKEW_MS = 60_000;
/** Newest first; about 100 bytes each, under the cache's 1 MB record limit. */
const DURATION_MAX_FILES = 5_000;
const durationKey = (place: ExecutionPlace) => `head file durations, ${place}`;
/** The first run of a file, or its whole-file retry with twice the limit. */
const HEAD_FILE = /^touched-tests: head file (?:retry file )?(.+?): (\d+)ms wall; (\d+) failures; complete(?:;|$)/gm;
/** Used for a file without a recorded time. 283 files timed in publication
 * logs of December 2026 averaged 23 s, the nested ones 48 s. */
export const UNTIMED_FILE_MS = 30_000;
export const UNTIMED_NESTED_FILE_MS = 45_000;
const untimedMs = (file: string) => nestedComparisonFile(file) ? UNTIMED_NESTED_FILE_MS : UNTIMED_FILE_MS;

const durationStore = (root: string) => new GateCache<TestDurations>(cacheDirectory(root, "test-durations"),
  (value): value is TestDurations => !!value && typeof value === "object" && !Array.isArray(value), DURATION_MAX_AGE_MS);

export function usableDuration(value: unknown, now: number): value is TestDuration {
  if (!value || typeof value !== "object") return false;
  const { ms, at } = value as Partial<TestDuration>;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > DURATION_MAX_MS || typeof at !== "string") return false;
  const age = now - Date.parse(at);
  return age >= -DURATION_CLOCK_SKEW_MS && age <= DURATION_MAX_AGE_MS;
}

const usableDurations = (store: GateCache<TestDurations>, place: ExecutionPlace, now: number) =>
  new Map(Object.entries(store.read(durationKey(place)) ?? {}).filter(([, value]) => usableDuration(value, now)));

/** Usable times of one place by repository path. An unreadable store is an empty one. */
export function readTestDurations(root: string, place: ExecutionPlace, now = Date.now()): ReadonlyMap<string, number> {
  try { return new Map([...usableDurations(durationStore(root), place, now)].map(([file, { ms }]) => [file, ms])); }
  catch { return new Map(); }
}

/** Keep the times of the files this step selected; a test's own output can
 * print the same line about another file. A file with failures may have done
 * a fraction of its work, so its time only ever raises the file's price. Two
 * lanes finishing together can lose one side's times, which costs the next
 * estimate its precision only. */
export function recordTestDurations(root: string, place: ExecutionPlace, command: readonly string[], output: string, now = Date.now()): void {
  const selected = new Set(command.map(file => file.replace(/^\.\//, "")));
  const at = new Date(now).toISOString();
  const observed = [...output.matchAll(HEAD_FILE)].map(([, file, ms, failures]) => ({ file: file!, value: { ms: Number(ms), at }, failed: Number(failures) > 0 }))
    .filter(({ file, value }) => selected.has(file) && usableDuration(value, now));
  if (!observed.length) return;
  try {
    const store = durationStore(root), times = usableDurations(store, place, now);
    for (const { file, value, failed } of observed) {
      if (!failed || value.ms > (times.get(file)?.ms ?? untimedMs(file))) times.set(file, value);
    }
    store.write(durationKey(place), Object.fromEntries([...times]
      .sort(([, a], [, b]) => b.at.localeCompare(a.at)).slice(0, DURATION_MAX_FILES)));
  } catch { /* A missing time costs an estimate, never a verdict. */ }
}

/** Typical times from the same logs; a step not named here counts a minute. */
const STEP_MS: Readonly<Record<string, number>> = { types: 300_000, eslint: 90_000 };
const OTHER_STEP_MS = 60_000;
/** Upload, install and report of a comparator step, beside its files. */
const COMPARISON_SETUP_MS = 30_000;
/** The same selection took between 153 s and 500 s as load changed, and a red
 * head adds a sample of its failing files on the base. */
const HEADROOM = 1.5;
const COMPARATOR_STEPS = new Set(["touched tests", "Linux tests", "runtime verdict tests"]);
/** They run beside the admitted checks, never in their queue. */
const PARALLEL_STEPS = new Set(["privacy", "publication whitespace"]);

export interface PlannedCheck { readonly step: Step; readonly files?: readonly string[] }
export interface PlanBudget {
  /** What the publication should be given, pack margin included, before the
      path floors and the cap. Zero when the plan runs no checks here. */
  requiredMs: number;
  /** One line naming the plan's size when its checks cannot fit the cap. */
  overCap?: string;
}

function comparisonMs(files: readonly string[], durations: ReadonlyMap<string, number>, runnerCap: number): number {
  const time = (file: string) => durations.get(file) ?? untimedMs(file);
  const sum = (selected: readonly string[]) => selected.reduce((total, file) => total + time(file), 0);
  const nested = files.filter(nestedComparisonFile);
  return COMPARISON_SETUP_MS + Math.max(sum(files) / Math.max(1, comparisonFileWorkers(files, runnerCap)),
    sum(nested) / Math.max(1, comparisonFileWorkers(nested, runnerCap)), ...files.map(time));
}

/** The one estimate behind the publisher's and the direct hook's budget.
 * Steps of a lane run one after another and add up; lanes overlap, so the
 * longest decides. A step outside every lane runs before all of them.
 * `durationsFor` gives the times of the place that will run the step. */
export function planBudget(checks: readonly PlannedCheck[], durationsFor: (step: Step) => ReadonlyMap<string, number>, runnerCap: number): PlanBudget {
  const lanes = new Map<string, number>();
  let before = 0, tests = 0, timed = 0;
  const local = checks.filter(({ step }) => !PARALLEL_STEPS.has(step.name));
  for (const { step, files = [] } of local) {
    let ms = STEP_MS[step.name] ?? OTHER_STEP_MS;
    if (COMPARATOR_STEPS.has(step.name)) {
      const durations = durationsFor(step);
      ms = comparisonMs(files, durations, runnerCap);
      tests += files.length;
      timed += files.filter(file => durations.has(file)).length;
    }
    if (step.lane) lanes.set(step.lane, (lanes.get(step.lane) ?? 0) + ms);
    else before += ms;
  }
  const checksMs = before + Math.max(0, ...lanes.values());
  if (!checksMs) return { requiredMs: 0 };
  const requiredMs = Math.ceil(checksMs * HEADROOM / 60_000) * 60_000 + PUBLICATION_PACK_MARGIN_MS;
  if (checksMs + PUBLICATION_PACK_MARGIN_MS <= DEADLINE_RETRY_PUBLICATION_PUSH_MS) return { requiredMs };
  return { requiredMs, overCap: `the publication plan exceeds the ${DEADLINE_RETRY_PUBLICATION_PUSH_MS / 60_000}-minute cap: `
    + `${local.length} checks with ${tests} test files (${timed} with recorded times) need about ${Math.ceil((checksMs + PUBLICATION_PACK_MARGIN_MS) / 60_000)} minutes; `
    + "every check still runs, and the budget may end before the last verdict" };
}
