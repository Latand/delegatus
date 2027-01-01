import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import {
  CANDIDATE_LOAD_LIMITS, assessCandidateLoad, candidateLoadSignals, candidateMissingLoadDetail,
  type CandidateLoadSummary, type MissingLoadSensor,
} from "./candidateLoadSampler";
import {
  CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION,
  CANDIDATE_PERFORMANCE_SCENARIO,
  candidatePerformanceEvidence,
  candidatePerformanceTimings,
  type CandidatePerformanceEvidence,
} from "./candidatePerformance";
import {
  CANDIDATE_CONFIRMATION_PAIRS, candidateTimingComparison, candidateTimingVector,
  type CandidateBreach, type CandidateTimingChange, type CandidateTimingPair, type CandidateTimingVector,
} from "./candidatePerformanceMetrics";

export const CANDIDATE_ARTIFACT_CHECK = "candidate-performance-evidence";
export const CANDIDATE_ARTIFACT_WORKFLOW = ".github/workflows/candidate-performance.yml";
export const CANDIDATE_ARTIFACT_LIMIT = 60_000;
const ACTIONS_APP_ID = 15368;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export interface CandidateArtifactBinding { revision: string; tree: string }
export interface CandidateArtifactRunnerClass { arch: string; cpus: number; memoryGiB: number }
export interface CandidateArtifactConditions extends CandidateArtifactRunnerClass {
  runnerImage: string;
  cpuModel: string;
  kernel: string;
  docker: string;
  bun: string;
  chromium: string;
  quota: { cpus: number; memoryGiB: number; network: "none" };
}
export interface CandidateArtifactBase {
  revision: string;
  runId: number;
  scenarioVersion: number;
  timings: CandidateTimingVector;
}
interface CandidateArtifactConfirmationRun { timings: CandidateTimingVector; load: CandidateLoadSummary }
export interface CandidateArtifactConfirmation {
  base: CandidateArtifactConfirmationRun;
  candidate: CandidateArtifactConfirmationRun;
}
export interface CandidateArtifactAttempt {
  phase: "initial" | "confirmation-base" | "confirmation-candidate";
  startedAt: string;
  durationMs: number;
  load: CandidateLoadSummary | null;
  spoiled: boolean;
  missingSensors?: MissingLoadSensor[];
  signals: string[];
  breaches: CandidateBreach[];
  cpu: number | null;
  timings: CandidateTimingVector | null;
}
export interface CandidateArtifactProducer {
  path: typeof CANDIDATE_ARTIFACT_WORKFLOW;
  runId: number;
  runAttempt: number;
  event: "push" | "workflow_dispatch" | "pull_request";
  ref: string;
}
export interface CandidateArtifactEvidence {
  schema: 1;
  artifact: CandidateArtifactBinding & { image: { id: string; revisionLabel: string }; arch: string };
  scenario: { id: typeof CANDIDATE_PERFORMANCE_SCENARIO.id; version: number; harnessDigest: string };
  producer: CandidateArtifactProducer;
  conditions: CandidateArtifactConditions;
  loadLimits: typeof CANDIDATE_LOAD_LIMITS;
  attempts: CandidateArtifactAttempt[];
  final: { report: CandidatePerformanceEvidence; load: CandidateLoadSummary } | null;
  base: CandidateArtifactBase | null;
  confirmation: CandidateArtifactConfirmation | null;
  comparison: { regressions: CandidateTimingChange[]; notes: CandidateTimingChange[] };
  verdict: "pass" | "regression" | "failed" | "spoiled" | "missing-load";
  detail: string;
  cpu: { containerSeconds: (number | null)[] } & (
    { runnerSeconds: number; runnerIssue?: never } | { runnerSeconds: null; runnerIssue: string }
  );
}

interface CandidateArtifactRefusal {
  state: "refused" | "pending" | "unavailable";
  detail: string;
  retryAfter?: string;
}
export type CandidateArtifactVerdict = { state: "pass"; evidence: CandidateArtifactEvidence; notes: CandidateTimingChange[] } | CandidateArtifactRefusal;

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const matches = (value: unknown, expression: RegExp) => typeof value === "string" && expression.test(value);
const loadNumbers = ["containerCpuSeconds", "outsideCores", "stealPercent", "swapInMiBPerSecond", "hostMemoryFullMax", "containerMemoryFullMax"] as const;
export function candidateLoadSummaryValid(value: unknown): value is CandidateLoadSummary {
  const partial = fields(value).partial;
  if (partial !== undefined && partial !== false) return false;
  const load = fields(value);
  const hostCpusValid = positive(load.hostCpus) || (load.hostCpus === 0 && load.outsideCores === null && load.stealPercent === null);
  return hostCpusValid && positive(load.samples) && finite(load.durationMs) && Number(load.durationMs) > 0
    && typeof load.preflightTimedOut === "boolean" && loadNumbers.every(key => load[key] === null || finite(load[key]));
}
function timingsValid(value: unknown): value is CandidateTimingVector {
  const timings = Object.entries(fields(value));
  return timings.length > 0 && timings.length <= 100 && timings.every(([key, item]) => key.length <= 160 && finite(item));
}
function confirmationRunValid(value: unknown): value is CandidateArtifactConfirmationRun {
  const run = fields(value);
  return timingsValid(run.timings) && candidateLoadSummaryValid(run.load);
}

function malformed(field: string): never {
  throw new Error(`malformed candidate artifact evidence at ${field}`);
}

export function parseCandidateArtifactEvidence(text: string): CandidateArtifactEvidence {
  if (text.length > CANDIDATE_ARTIFACT_LIMIT) malformed("size");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { malformed("JSON"); }
  const evidence = fields(parsed);
  if (evidence.schema !== 1) malformed("schema");
  const artifact = fields(evidence.artifact);
  const image = fields(artifact.image);
  if (!matches(artifact.revision, SHA) || !matches(artifact.tree, SHA) || !matches(image.id, DIGEST)
    || !matches(image.revisionLabel, SHA) || typeof artifact.arch !== "string" || !artifact.arch) malformed("artifact");
  const scenario = fields(evidence.scenario);
  if (scenario.id !== CANDIDATE_PERFORMANCE_SCENARIO.id || !positive(scenario.version)
    || !matches(scenario.harnessDigest, DIGEST)) malformed("scenario");
  const producer = fields(evidence.producer);
  if (producer.path !== CANDIDATE_ARTIFACT_WORKFLOW || !positive(producer.runId) || !positive(producer.runAttempt)
    || !["push", "workflow_dispatch", "pull_request"].includes(String(producer.event)) || typeof producer.ref !== "string") malformed("producer");
  const conditions = fields(evidence.conditions);
  const quota = fields(conditions.quota);
  if (!positive(conditions.cpus) || !positive(conditions.memoryGiB) || conditions.arch !== artifact.arch
    || quota.cpus !== 4 || quota.memoryGiB !== 12 || quota.network !== "none"
    || ["runnerImage", "cpuModel", "kernel", "docker", "bun", "chromium"].some(key => typeof conditions[key] !== "string")) malformed("conditions");
  const attempts = evidence.attempts;
  if (!Array.isArray(attempts) || attempts.length === 0 || attempts.length > 3 + CANDIDATE_CONFIRMATION_PAIRS * 4 || attempts.some(value => {
    const item = fields(value);
    const load = item.load;
    if (load !== null && !candidateLoadSummaryValid(load)) return true;
    return !["initial", "confirmation-base", "confirmation-candidate"].includes(String(item.phase))
      || typeof item.startedAt !== "string" || !finite(item.durationMs)
      || (item.cpu !== null && !finite(item.cpu)) || typeof item.spoiled !== "boolean"
      || (item.missingSensors !== undefined && (!Array.isArray(item.missingSensors)
        || JSON.stringify(item.missingSensors) !== JSON.stringify(assessCandidateLoad(load, "ci").missingSensors)))
      || (item.timings !== null && !timingsValid(item.timings))
      || !Array.isArray(item.signals) || item.signals.some(signal => typeof signal !== "string")
      || !Array.isArray(item.breaches) || item.breaches.length > 20 || item.breaches.some(value => {
        const breach = fields(value);
        return !["scenario", "state", "deadline", "measurement"].includes(String(breach.kind)) || typeof breach.text !== "string";
      });
  })) malformed("attempts");
  if (evidence.final !== null) {
    const final = fields(evidence.final);
    if (!candidateLoadSummaryValid(final.load)) malformed("final.load");
    try { candidatePerformanceEvidence(final.report); } catch { malformed("final.report"); }
  }
  if (evidence.final && !attempts.some(value => {
    const attempt = fields(value);
    const report = fields(fields(evidence.final).report);
    const load = fields(fields(evidence.final).load);
    const timings = fields(attempt.timings);
    let finalTimings: CandidateTimingVector;
    try { finalTimings = candidateTimingVector(candidatePerformanceTimings(candidatePerformanceEvidence(report).measurements!)); }
    catch { return false; }
    return attempt.phase === "initial" && attempt.spoiled === false && attempt.load !== null
      && JSON.stringify(attempt.load) === JSON.stringify(load)
      && JSON.stringify(timings) === JSON.stringify(finalTimings);
  })) malformed("final.attempt");
  const base = fields(evidence.base);
  if (evidence.base !== null && (!matches(base.revision, SHA) || base.revision === artifact.revision
    || !positive(base.runId) || base.scenarioVersion !== scenario.version || !timingsValid(base.timings))) malformed("base");
  const confirmation = fields(evidence.confirmation);
  if (evidence.confirmation !== null && (!evidence.base || !confirmationRunValid(confirmation.base)
    || !confirmationRunValid(confirmation.candidate))) malformed("confirmation");
  if (evidence.confirmation && [fields(fields(evidence.confirmation).base), fields(fields(evidence.confirmation).candidate)].some((run, index) =>
    !attempts.some(value => {
      const attempt = fields(value);
      return attempt.phase === (index === 0 ? "confirmation-base" : "confirmation-candidate")
        && attempt.spoiled === false && JSON.stringify(attempt.load) === JSON.stringify(run.load)
        && JSON.stringify(attempt.timings) === JSON.stringify(run.timings);
    }))) malformed("confirmation.attempt");
  const cpu = fields(evidence.cpu);
  const runnerCpuValid = cpu.runnerSeconds === null
    ? evidence.verdict !== "pass" && evidence.verdict !== "regression"
      && typeof cpu.runnerIssue === "string" && cpu.runnerIssue.trim().length > 0
    : finite(cpu.runnerSeconds) && cpu.runnerIssue === undefined;
  if (!runnerCpuValid || !Array.isArray(cpu.containerSeconds) || cpu.containerSeconds.length !== attempts.length
    || cpu.containerSeconds.some(value => value !== null && !finite(value))) malformed("cpu");
  const comparison = fields(evidence.comparison);
  if (!Array.isArray(comparison.regressions) || !Array.isArray(comparison.notes)) malformed("comparison");
  const limits = fields(evidence.loadLimits);
  if (!Object.keys(CANDIDATE_LOAD_LIMITS).every(key => finite(limits[key]))) malformed("loadLimits");
  if (!["pass", "regression", "failed", "spoiled", "missing-load"].includes(String(evidence.verdict))
    || typeof evidence.detail !== "string" || !evidence.detail || /[\r\n]/.test(evidence.detail)) malformed("verdict");
  return parsed as CandidateArtifactEvidence;
}

/** Unknown failures retain their refusal. Only known deadline and measurement
 * breaches from the raw readings are eligible for a spoiled repeat. */
export function candidateArtifactAttemptBreaches(report: CandidatePerformanceEvidence): CandidateBreach[] {
  const kinds: CandidateBreach[] = [];
  const normalized = candidatePerformanceEvidence(report, kinds);
  if (normalized.ok) return [];
  const unclassified = new Set([...normalized.breaches, ...(normalized.detail ? [normalized.detail] : [])]);
  for (const breach of kinds) unclassified.delete(breach.text);
  for (const text of unclassified) kinds.push({ kind: "state", text });
  if (!kinds.length) kinds.push({ kind: "state", text: "the scenario refused without a reason" });
  return kinds;
}

/** A spoiled member discards its entire pair. Adjacent phases bind each
 * candidate reading to a distinct measurement of the base on the same runner. */
export function artifactTimingPairs(attempts: readonly CandidateArtifactAttempt[]): CandidateTimingPair[] {
  const clean = (attempt: CandidateArtifactAttempt) => !attempt.spoiled && !attempt.breaches.length
    && candidateLoadSummaryValid(attempt.load) && !candidateLoadSignals(attempt.load, "ci").length;
  const pairs: CandidateTimingPair[] = [];
  for (let index = 1; index < attempts.length; index++) {
    const base = attempts[index - 1]!;
    const candidate = attempts[index]!;
    if (base.phase === "confirmation-base" && candidate.phase === "confirmation-candidate"
      && base.timings && candidate.timings && clean(base) && clean(candidate)) {
      pairs.push({ base: base.timings, candidate: candidate.timings });
    }
  }
  return pairs;
}

export function candidateArtifactRegressionDetail(regressions: readonly CandidateTimingChange[]): string {
  return `confirmed artifact regression: ${regressions.map(({ metric, base, candidate }) => `${metric} ${candidate}ms against ${base}ms`).join(", ")}`;
}

export function candidateArtifactVerdict(
  evidence: CandidateArtifactEvidence, binding: CandidateArtifactBinding,
): CandidateArtifactVerdict {
  const refuse = (detail: string): CandidateArtifactRefusal => ({
    state: "refused", detail: `${detail}; dispatch the candidate-performance workflow for the exact revision`,
  });
  const { artifact, scenario, verdict, final, base, confirmation } = evidence;
  if (artifact.revision !== binding.revision || artifact.image.revisionLabel !== binding.revision || artifact.tree !== binding.tree) {
    return refuse(`artifact evidence names ${artifact.revision}/${artifact.tree} (image revision ${artifact.image.revisionLabel}); the candidate is ${binding.revision}/${binding.tree}`);
  }
  if (scenario.version < CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION) {
    return refuse(`artifact evidence measured scenario ${scenario.version}; this release accepts ${CANDIDATE_PERFORMANCE_MIN_SCENARIO_VERSION} or later`);
  }
  if (verdict !== "pass" && verdict !== "regression") return refuse(evidence.detail);
  if (!final) return refuse("artifact evidence has no final measurement");
  if (!candidateLoadSummaryValid(final.load)) return refuse("artifact final load summary is incomplete or invalid");
  if (confirmation && (!confirmationRunValid(confirmation.base) || !confirmationRunValid(confirmation.candidate))) {
    return refuse("artifact confirmation load or timings are incomplete or invalid");
  }
  const report = candidatePerformanceEvidence(final.report);
  if (!report.ok || !report.measurements) return refuse(report.detail ?? "the artifact scenario refused the release");
  if (report.scenario?.id !== scenario.id || report.scenario.version !== scenario.version
    || JSON.stringify(report.load) !== JSON.stringify(final.load) || report.cpu !== final.load.containerCpuSeconds) {
    return refuse("artifact final measurement disagrees with its scenario or load record");
  }
  const { missingSensors, signals } = assessCandidateLoad(final.load, "ci");
  if (missingSensors.length) return refuse(`artifact measurement inconclusive: ${candidateMissingLoadDetail(missingSensors)}`);
  if (signals.length) return refuse(`artifact measurement was spoiled: ${signals.join(", ")}`);
  if (!evidence.attempts.some(attempt => attempt.phase === "initial" && !attempt.spoiled && attempt.load
    && JSON.stringify(attempt.load) === JSON.stringify(final.load)
    && JSON.stringify(attempt.timings) === JSON.stringify(candidateTimingVector(candidatePerformanceTimings(report.measurements!))))) {
    return refuse("artifact final measurement has no matching clean attempt");
  }
  const metrics = candidatePerformanceTimings(report.measurements);
  const pairs = artifactTimingPairs(evidence.attempts);
  const { flags, regressions, notes } = candidateTimingComparison(metrics, base?.timings ?? null, pairs);
  if (flags.length && (!confirmation || pairs.length !== CANDIDATE_CONFIRMATION_PAIRS
    || pairs.some(pair => flags.some(({ metric }) => !Object.hasOwn(pair.base, metric) || !Object.hasOwn(pair.candidate, metric))))) {
    return refuse("artifact timing flags lack three clean paired measurements");
  }
  if (regressions.length) {
    return refuse(`artifact timing regression: ${regressions.map(item => `${item.metric} ${item.candidate} ms against ${item.base} ms`).join(", ")}`);
  }
  if (verdict === "regression") {
    for (const attempt of evidence.attempts) {
      const breach = attempt.breaches.find(({ kind }) => !attempt.spoiled || kind === "state" || kind === "scenario");
      if (breach) return refuse(breach.text);
    }
    // An older producer could refuse an absolute-line overrun after one clean pair.
    // Only reconsider timing observations traceable to the raw readings.
    if (!confirmation || !pairs.some(pair =>
      JSON.stringify(pair.base) === JSON.stringify(confirmation.base.timings)
      && JSON.stringify(pair.candidate) === JSON.stringify(confirmation.candidate.timings))) return refuse(evidence.detail);
    const stored = evidence.comparison.regressions;
    const backedByReadings = stored.every(change => change && change.base !== null
      && Object.hasOwn(confirmation.base.timings, change.metric) && Object.hasOwn(confirmation.candidate.timings, change.metric)
      && notes.some(note => note.metric === change.metric && note.base === change.base && note.candidate === change.candidate));
    if (!stored.length || !backedByReadings || evidence.detail !== candidateArtifactRegressionDetail(stored).slice(0, 2_000)) return refuse(evidence.detail);
  }
  return { state: "pass", evidence, notes };
}

export function candidateArtifactExternalId(producer: CandidateArtifactProducer): string {
  return `candidate-performance:${producer.runId}:${producer.runAttempt}`;
}

export class CandidateArtifactHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter?: string) {
    super(`GitHub HTTP ${status}`);
  }
}

export async function candidateArtifactGitHub(
  fetcher: typeof fetch, repository: string, route: string, token?: string, body?: object,
): Promise<unknown> {
  if (!/^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(repository) || !route.startsWith("/")) throw new Error("invalid artifact repository");
  let url = `https://api.github.com/repos/${repository}${route}`;
  const options: RequestInit = {
    redirect: body ? "error" : "manual",
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  };
  let response = await fetcher(url, options);
  for (let hops = 0; !body && [301, 302, 303, 307, 308].includes(response.status); hops++) {
    const location = response.headers.get("location");
    const target = location ? URL.parse(location, url) : null;
    await response.body?.cancel();
    if (hops >= 3 || ![301, 307, 308].includes(response.status) || !target
      || target.protocol !== "https:" || target.host !== "api.github.com" || target.username || target.password) {
      throw new Error("GitHub artifact redirect refused");
    }
    url = target.href;
    response = await fetcher(url, options);
  }
  if (!response.ok) {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const retryAfter = (response.status === 403 || response.status === 429) && reset > 0 && reset < 8.64e12
      ? new Date(reset * 1_000).toISOString() : undefined;
    throw new CandidateArtifactHttpError(response.status, retryAfter);
  }
  return response.json();
}

function checkRuns(response: unknown): Fields[] {
  const runs = fields(response).check_runs;
  if (!Array.isArray(runs)) throw new Error("GitHub returned malformed artifact check runs");
  return runs.map(fields);
}

function publishedRef(producer: CandidateArtifactProducer): boolean {
  return producer.event === "push" && (producer.ref === "refs/heads/main" || /^refs\/tags\/v[^\s]+$/.test(producer.ref))
    || producer.event === "workflow_dispatch" && producer.ref === "refs/heads/main";
}

export function candidateArtifactCheckRoute(revision: string): string {
  if (!SHA.test(revision)) throw new Error("artifact revision is invalid");
  return `/commits/${revision}/check-runs?check_name=${CANDIDATE_ARTIFACT_CHECK}&filter=latest&per_page=100`;
}

export async function readCandidateArtifactEvidence(
  repository: string, binding: CandidateArtifactBinding, fetcher: typeof fetch = fetch,
  options: { token?: string; pendingLookup?: boolean } = {},
): Promise<CandidateArtifactVerdict> {
  const { revision } = binding;
  const missing = (): CandidateArtifactRefusal => ({
    state: "pending", detail: `no artifact evidence for ${revision}; dispatch the candidate-performance workflow for it`,
  });
  const request = (route: string) => candidateArtifactGitHub(fetcher, repository, route, options.token);
  try {
    const runs = checkRuns(await request(candidateArtifactCheckRoute(revision)))
      .filter(run => run.name === CANDIDATE_ARTIFACT_CHECK && fields(run.app).id === ACTIONS_APP_ID);
    runs.sort((a, b) => Number(b.id) - Number(a.id));
    const check = runs[0];
    const runResponse = options.pendingLookup === false ? {} : fields(await request("/actions/workflows/candidate-performance.yml/runs?per_page=100"));
    const workflowRuns = Array.isArray(runResponse.workflow_runs) ? runResponse.workflow_runs.map(fields)
      .filter(run => (run.event === "push" && run.head_sha === revision
          || run.event === "workflow_dispatch" && run.display_title === `Candidate performance ${revision}`)
        && ["push", "workflow_dispatch"].includes(String(run.event))
        && run.head_branch === "main" && positive(run.id)) : [];
    workflowRuns.sort((a, b) => Number(b.id) - Number(a.id) || Number(b.run_attempt ?? 0) - Number(a.run_attempt ?? 0));
    const latestRun = workflowRuns[0];
    const runIsActive = (run: Fields) => ["queued", "in_progress", "waiting", "pending", "requested"].includes(String(run.status));
    if (!check) {
      if (latestRun && runIsActive(latestRun)) return { state: "pending", detail: `artifact evidence for ${revision} is still being measured (run ${latestRun.id})` };
      if (latestRun?.status === "completed" && latestRun.conclusion && latestRun.conclusion !== "success") {
        return { state: "refused", detail: `artifact workflow run ${latestRun.id} failed before publishing evidence` };
      }
      return missing();
    }
    if (check.status !== "completed") {
      if (latestRun && runIsActive(latestRun)) return { state: "pending", detail: `artifact evidence for ${revision} is still being measured (run ${latestRun.id})` };
      if (latestRun?.status === "completed" && latestRun.conclusion && latestRun.conclusion !== "success") {
        return { state: "refused", detail: `artifact workflow run ${latestRun.id} failed before publishing evidence` };
      }
      return { state: "pending", detail: `artifact evidence for ${revision} is still being measured` };
    }
    const refusal = (cause: string): CandidateArtifactRefusal => ({
      state: "refused", detail: `artifact evidence for ${revision} ${cause}; dispatch the candidate-performance workflow for it`,
    });
    const output = fields(check.output).text;
    let evidence: CandidateArtifactEvidence;
    try { evidence = parseCandidateArtifactEvidence(typeof output === "string" ? output : ""); }
    catch (error) { return refusal(error instanceof Error ? error.message : "is malformed"); }
    const producer = evidence.producer;
    if (latestRun && (Number(latestRun.id) > producer.runId
      || Number(latestRun.id) === producer.runId && Number(latestRun.run_attempt ?? 1) > producer.runAttempt)) {
      if (runIsActive(latestRun)) return { state: "pending", detail: `artifact evidence for ${revision} is still being measured (run ${latestRun.id})` };
      if (latestRun.status === "completed" && latestRun.conclusion && latestRun.conclusion !== "success") {
        return { state: "refused", detail: `artifact workflow run ${latestRun.id} failed before publishing evidence` };
      }
      return { state: "pending", detail: `artifact evidence for ${revision} is awaiting run ${latestRun.id}` };
    }
    if (!publishedRef(producer) || check.head_sha !== revision || check.external_id !== candidateArtifactExternalId(producer)) {
      return refusal("came from an unexpected producer");
    }
    const workflow = fields(await request(`/actions/runs/${producer.runId}/attempts/${producer.runAttempt}`));
    const source = producer.ref.replace(/^refs\/(heads|tags)\//, "");
    if (workflow.path !== producer.path || workflow.event !== producer.event || workflow.head_branch !== source
      || workflow.id !== producer.runId || workflow.run_attempt !== producer.runAttempt
      || (producer.event === "push" && workflow.head_sha !== revision)) {
      return refusal(`came from an unexpected producer (${producer.path}, ${producer.event}, ${producer.ref})`);
    }
    if (workflow.status !== "completed") return { state: "pending", detail: `artifact evidence for ${revision} is still being measured (run ${producer.runId})` };
    if (evidence.verdict === "pass" && (check.conclusion !== "success" || workflow.conclusion !== "success")) {
      return refusal("claimed a pass without a successful producer run");
    }
    if (evidence.verdict === "regression" && (check.conclusion !== "failure" || workflow.conclusion !== "failure")) {
      return refusal("reported a regression with inconsistent producer conclusions");
    }
    return candidateArtifactVerdict(evidence, binding);
  } catch (error) {
    const retryAfter = error instanceof CandidateArtifactHttpError ? error.retryAfter : undefined;
    const cause = error instanceof CandidateArtifactHttpError ? error.message : "GitHub read failed";
    return {
      state: "unavailable",
      detail: `artifact evidence unavailable (${cause}${retryAfter ? `, retry after ${retryAfter}` : ""}); retry the deployment`,
      ...(retryAfter ? { retryAfter } : {}),
    };
  }
}

export async function expectedCandidateArtifactRepository(
  remote: string, containsWorkflow: () => Promise<boolean>,
): Promise<string | null> {
  const repository = githubRepositoryOfRemote(remote);
  return repository && await containsWorkflow() ? repository : null;
}
