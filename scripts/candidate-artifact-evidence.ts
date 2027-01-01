import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch, cpus, release, totalmem } from "node:os";
import path from "node:path";
import {
  CANDIDATE_ARTIFACT_CHECK,
  CANDIDATE_ARTIFACT_WORKFLOW,
  artifactTimingPairs,
  candidateArtifactAttemptBreaches,
  candidateArtifactExternalId,
  candidateArtifactGitHub,
  candidateArtifactRegressionDetail,
  candidateArtifactVerdict,
  candidateLoadSummaryValid,
  parseCandidateArtifactEvidence,
  readCandidateArtifactEvidence,
  type CandidateArtifactAttempt,
  type CandidateArtifactBase,
  type CandidateArtifactBinding,
  type CandidateArtifactConditions,
  type CandidateArtifactConfirmation,
  type CandidateArtifactEvidence,
  type CandidateArtifactProducer,
  type CandidateArtifactRunnerClass,
  type CandidateArtifactVerdict,
} from "../src/runtime-host/candidateArtifactEvidence";
import {
  CANDIDATE_LOAD_LIMITS, assessCandidateLoad, awaitCandidateLoadPreflight, candidateHostCpu, candidateMissingLoadDetail,
} from "../src/runtime-host/candidateLoadSampler";
import {
  CANDIDATE_GATE_TARGET, CANDIDATE_PERFORMANCE_SCENARIO, candidatePerformanceDockerArgs,
  candidatePerformanceTimings, parseCandidatePerformanceReport, type CandidatePerformanceEvidence,
} from "../src/runtime-host/candidatePerformance";
import { CANDIDATE_CONFIRMATION_PAIRS, candidateTimingComparison, candidateTimingVector, type CandidateBreach } from "../src/runtime-host/candidatePerformanceMetrics";

const QUOTA = { cpus: 4, memoryGiB: 12, network: "none" } as const;
// With the indexed delivery census (#4952), the same hosted runner class
// finished in 199.657 and 209.984 seconds (runs 48697319864 and 48704928129).
// Run 48743200081 reached three deadlines after task preparation, without a census trace.
const MEASUREMENT_TIMEOUT_MS = 600_000;
const SCENARIO_CLEANUP_TIMEOUT_MS = 5_000;
const PREFLIGHT_TIMEOUT_MS = 600_000;
const BUILD_TIMEOUT_MS = 1_500_000;
const REVISION = /^[a-f0-9]{40}$/;
const HARNESS_PATHS = [
  "Dockerfile", "src/lib/agent/registryPerformanceDataset.ts", "src/runtime-host/candidateLoadSampler.ts",
  "src/runtime-host/candidatePerformance.ts", "src/runtime-host/candidatePerformanceRun.ts",
  "src/runtime-host/candidatePerformanceMetrics.ts", "src/runtime-host/candidateDeliveryEvidence.ts",
  "src/runtime-host/candidateStateDataset.ts", "src/runtime-host/candidateBrowser.ts",
  "src/runtime-host/candidateBrowserRun.ts", "src/runtime-host/candidateRuntimeHost.ts",
];

export async function nearestCandidateArtifactBase(
  ancestors: readonly CandidateArtifactBinding[],
  conditions: CandidateArtifactRunnerClass,
  version: number,
  read: (binding: CandidateArtifactBinding) => Promise<CandidateArtifactVerdict>,
): Promise<CandidateArtifactBase | null> {
  for (const ancestor of ancestors.slice(0, 20)) {
    const verdict = await read(ancestor);
    if (verdict.state === "unavailable") throw new Error(`could not establish the artifact baseline: ${verdict.detail}`);
    if (verdict.state !== "pass") continue;
    const { evidence } = verdict;
    if (evidence.scenario.version !== version
      || evidence.conditions.arch !== conditions.arch
      || evidence.conditions.cpus !== conditions.cpus
      || evidence.conditions.memoryGiB !== conditions.memoryGiB
      || !evidence.final?.report.measurements) continue;
    return {
      revision: ancestor.revision, runId: evidence.producer.runId, scenarioVersion: version,
      timings: candidateTimingVector(candidatePerformanceTimings(evidence.final.report.measurements)),
    };
  }
  return null;
}

export interface Measurement {
  startedAt: string;
  durationMs: number;
  report: CandidatePerformanceEvidence | null;
  /** Host control observed its own deadline or an independent execution error. */
  failure?: CandidateBreach;
  preflightTimedOut?: boolean;
}

export function classifyArtifactMeasurement(
  measurement: Measurement,
): Omit<CandidateArtifactAttempt, "phase" | "timings"> {
  const { report, startedAt, durationMs } = measurement;
  const load = candidateLoadSummaryValid(report?.load) ? report.load : null;
  const breaches = report ? candidateArtifactAttemptBreaches(report) : [];
  if (measurement.failure) breaches.push(measurement.failure);
  const { missingSensors, signals } = measurement.preflightTimedOut
    ? { missingSensors: [], signals: ["CPU pressure did not clear before measurement"] }
    : assessCandidateLoad(load, "ci");
  const spoiled = signals.length > 0 && !breaches.some(({ kind }) => kind === "scenario" || kind === "state");
  return {
    startedAt, durationMs, load, spoiled, signals, breaches, cpu: load?.containerCpuSeconds ?? null,
    ...(missingSensors.length ? { missingSensors } : {}),
  };
}

function inconclusiveAttempt(attempt: CandidateArtifactAttempt): { verdict: "missing-load" | "spoiled"; reason: string } | null {
  if (attempt.breaches.some(({ kind }) => kind === "scenario" || kind === "state")) return null;
  if (attempt.missingSensors?.length) {
    const missing = candidateMissingLoadDetail(attempt.missingSensors);
    const context = [...attempt.breaches.map(({ text }) => text), ...attempt.signals];
    return { verdict: "missing-load", reason: context.length ? `${missing} (${context.join(", ")})` : missing };
  }
  if (attempt.spoiled) return { verdict: "spoiled", reason: `spoiled by outside load (${attempt.signals.join(", ")})` };
  return null;
}

type GateImage = CandidateArtifactEvidence["artifact"]["image"];
type MeasurementPorts = {
  run(image: GateImage, confirm: boolean): Promise<Measurement>;
  base(version: number): Promise<CandidateArtifactBase | null>;
  buildBase(revision: string): Promise<GateImage>;
  confirmationFits?(durationMs: number): boolean;
};
type Measurements = Pick<CandidateArtifactEvidence, "attempts" | "final" | "base" | "confirmation" | "comparison" | "verdict" | "detail">;

export async function measureCandidateArtifact(image: GateImage, ports: MeasurementPorts): Promise<Measurements> {
  const result: Measurements = {
    attempts: [], final: null, base: null, confirmation: null, comparison: { notes: [], regressions: [] },
    verdict: "spoiled", detail: "artifact measurement inconclusive: no clean attempt",
  };
  const retain = ({ report, ...measurement }: Measurement, phase: CandidateArtifactAttempt["phase"], expectedVersion?: number) => {
    const reading = report && (report.scenario?.id !== CANDIDATE_PERFORMANCE_SCENARIO.id
      || !Number.isSafeInteger(report.scenario.version) || report.scenario.version < 1
      || (expectedVersion !== undefined && report.scenario.version !== expectedVersion))
      ? { ...measurement, report, failure: { kind: "scenario" as const, text: "the image reported an unexpected scenario version" } }
      : { ...measurement, report };
    const attempt = classifyArtifactMeasurement(reading);
    const timings = reading.report?.measurements
      ? candidateTimingVector(candidatePerformanceTimings(reading.report.measurements)) : null;
    const recorded = { ...attempt, phase, timings, breaches: attempt.breaches.slice(0, 20) };
    result.attempts.push(recorded);
    return recorded;
  };
  for (let index = 0; index < 3; index++) {
    const measurement = await ports.run(image, false);
    const attempt = retain(measurement, "initial");
    const inconclusive = inconclusiveAttempt(attempt);
    if (inconclusive) {
      result.verdict = inconclusive.verdict;
      result.detail = `artifact measurement inconclusive: ${inconclusive.reason}`;
      continue;
    }
    if (attempt.breaches.length || !measurement.report?.measurements || !attempt.load) {
      return { ...result, verdict: "failed", detail: attempt.breaches[0]?.text ?? "the artifact supplied no usable measurements" };
    }
    const { log: _log, ...report } = measurement.report;
    result.final = { report, load: attempt.load };
    break;
  }
  if (!result.final?.report.measurements || !result.final.report.scenario) return result;
  const version = result.final.report.scenario.version;
  result.base = await ports.base(version);
  const metrics = candidatePerformanceTimings(result.final.report.measurements);
  const initial = candidateTimingComparison(metrics, result.base?.timings ?? null);
  result.comparison.notes = initial.notes;
  if (initial.flags.length && result.base) {
    const budget = { verdict: "spoiled", detail: "artifact confirmation inconclusive: workflow time budget exhausted" } as const;
    if (ports.confirmationFits?.(BUILD_TIMEOUT_MS) === false) return { ...result, ...budget };
    const baseImage = await ports.buildBase(result.base.revision);
    let completed = 0;
    let interrupted: ReturnType<typeof inconclusiveAttempt> = null;
    while (completed < CANDIDATE_CONFIRMATION_PAIRS) {
      if (ports.confirmationFits?.(2 * MEASUREMENT_TIMEOUT_MS) === false) {
        return interrupted
          ? {
            ...result, verdict: interrupted.verdict,
            detail: `artifact confirmation inconclusive: ${interrupted.reason}. The workflow time budget prevented a retry.`,
          }
          : { ...result, ...budget };
      }
      const pair: CandidateArtifactConfirmation["base"][] = [];
      for (const member of [baseImage, image]) {
        const measurement = await ports.run(member, true);
        const attempt = retain(measurement, member === baseImage ? "confirmation-base" : "confirmation-candidate", version);
        const inconclusive = inconclusiveAttempt(attempt);
        if (inconclusive) {
          if (interrupted) return { ...result, verdict: inconclusive.verdict, detail: `artifact confirmation inconclusive after retry: ${inconclusive.reason}` };
          interrupted = inconclusive;
          break;
        }
        if (attempt.breaches.length || !attempt.timings || !attempt.load) {
          return { ...result, verdict: "failed", detail: `artifact confirmation failed: ${attempt.breaches[0]?.text ?? "no usable measurements"}` };
        }
        pair.push({ timings: attempt.timings, load: attempt.load });
      }
      if (pair.length === 2) {
        interrupted = null;
        result.confirmation = { base: pair[0]!, candidate: pair[1]! };
        completed++;
      }
    }
    const { notes, regressions } = candidateTimingComparison(metrics, result.base.timings, artifactTimingPairs(result.attempts));
    result.comparison = { notes, regressions };
    if (regressions.length) {
      return {
        ...result, verdict: "regression",
        detail: candidateArtifactRegressionDetail(regressions),
      };
    }
  }
  return { ...result, verdict: "pass", detail: "candidate artifact performance passed" };
}

export function retainArtifactRunnerCpu(
  measured: Measurements, startSnapshot: string, endSnapshot: string, ticksPerSecond: number,
): Measurements & Pick<CandidateArtifactEvidence, "cpu"> {
  const start = candidateHostCpu(startSnapshot);
  const end = candidateHostCpu(endSnapshot);
  const containerSeconds = measured.attempts.map(item => item.cpu);
  let runnerIssue: string;
  if (!start) runnerIssue = "the artifact job's starting /proc/stat CPU counters are missing or incomplete";
  else if (!end) runnerIssue = "the artifact job's ending /proc/stat CPU counters are missing or incomplete";
  else if (end.busy < start.busy) runnerIssue = "the artifact job's /proc/stat busy CPU counter went backwards";
  else if (!Number.isSafeInteger(ticksPerSecond) || ticksPerSecond <= 0) runnerIssue = "the artifact job could not read CLK_TCK";
  else return { ...measured, cpu: { runnerSeconds: (end.busy - start.busy) / ticksPerSecond, containerSeconds } };
  return {
    ...measured,
    verdict: measured.verdict === "pass" || measured.verdict === "regression" ? "failed" : measured.verdict,
    detail: measured.verdict === "pass" ? runnerIssue : `${measured.detail} (${runnerIssue})`,
    cpu: { runnerSeconds: null, runnerIssue, containerSeconds },
  };
}

function readRunnerCpuSnapshot(file: string): string {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

function childEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return env;
}

async function command(argv: string[], timeoutMs = 30_000, options: { live?: boolean } = {}): Promise<string> {
  const child = Bun.spawn(argv, {
    stdout: options.live ? "inherit" : "pipe", stderr: "inherit", env: childEnvironment(),
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
  try {
    const [code, text] = await Promise.all([child.exited, child.stdout instanceof ReadableStream ? new Response(child.stdout).text() : ""]);
    if (timedOut) throw new Error("artifact command reached its deadline");
    if (code !== 0) throw new Error(`${argv[0]} ${argv[1]} exited ${code}`);
    return text.trim();
  } finally { clearTimeout(timer); }
}

async function git(...args: string[]): Promise<string> {
  return command(["git", "--no-replace-objects", ...args]);
}

async function candidateBinding(revision: string): Promise<CandidateArtifactBinding> {
  if (!REVISION.test(revision)) throw new Error("artifact revision must be a full commit SHA");
  return { revision, tree: await git("rev-parse", "--verify", `${revision}^{tree}`) };
}

async function harnessDigest(revision: string): Promise<string> {
  const tree = await git("ls-tree", revision, "--", ...HARNESS_PATHS);
  return `sha256:${createHash("sha256").update(tree).digest("hex")}`;
}

async function buildImage(binding: CandidateArtifactBinding, scratch: string, saveCache = true): Promise<GateImage> {
  const context = mkdtempSync(path.join(scratch, "context-"));
  const archive = `${context}.tar`;
  const tag = `candidate-evidence:${binding.revision}`;
  try {
    await git("archive", "--format=tar", `--output=${archive}`, binding.revision);
    await command(["tar", "-xf", archive, "-C", context]);
    await command([
      "docker", "buildx", "build", "--load", "--target", CANDIDATE_GATE_TARGET,
      "--label", `dev.live-log-viewer.revision=${binding.revision}`,
      "--label", `dev.live-log-viewer.tree=${binding.tree}`,
      ...(process.env.ACTIONS_RUNTIME_TOKEN ? ["--cache-from", "type=gha,scope=candidate-performance"] : []),
      ...(process.env.ACTIONS_RUNTIME_TOKEN && saveCache ? ["--cache-to", "type=gha,scope=candidate-performance,mode=max,ignore-error=true"] : []),
      "-t", tag, context,
    ], BUILD_TIMEOUT_MS, { live: true });
    const inspected = await command(["docker", "image", "inspect", "--format",
      '{{.Id}} {{index .Config.Labels "dev.live-log-viewer.revision"}} {{index .Config.Labels "dev.live-log-viewer.tree"}}', tag]);
    const [id, revisionLabel, treeLabel] = inspected.split(/\s+/);
    if (!id || !/^sha256:[a-f0-9]{64}$/.test(id) || revisionLabel !== binding.revision || treeLabel !== binding.tree) {
      throw new Error("the measured image has a mismatched build identity");
    }
    return { id, revisionLabel };
  } finally {
    rmSync(archive, { force: true });
    rmSync(context, { recursive: true, force: true });
  }
}

export async function runArtifactScenario(
  argv: string[], output: string, container: { stop(): Promise<unknown>; remove(): Promise<unknown> },
  deadline = AbortSignal.timeout(MEASUREMENT_TIMEOUT_MS),
  drainTimeoutMs = SCENARIO_CLEANUP_TIMEOUT_MS,
): Promise<Pick<Measurement, "report" | "failure">> {
  const logFd = openSync(output, "w");
  const expired = Promise.withResolvers<null>();
  const onDeadline = () => expired.resolve(null);
  deadline.addEventListener("abort", onDeadline, { once: true });
  try {
    const failure = { kind: "deadline", text: "the artifact scenario reached its deadline" } as const;
    if (deadline.aborted) {
      writeFileSync(logFd, `[candidate artifact] ${failure.text}\n`);
      return { report: null, failure };
    }
    const unreadable = { kind: "state", text: "the artifact scenario exited without a readable report" } as const;
    let child;
    try { child = Bun.spawn(argv, { stdout: "pipe", stderr: logFd, env: childEnvironment() }); }
    catch { return { report: null, failure: unreadable }; }

    // Both streams reach the attempt log live. Only stdout carries the report protocol.
    const capture = new AbortController();
    const stdout = child.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        writeFileSync(logFd, chunk);
        controller.enqueue(chunk);
      },
    }), { signal: capture.signal });
    const finished = Promise.all([child.exited.catch(() => -1), new Response(stdout).text().catch(() => "")]);
    const outcome = await Promise.race([finished, expired.promise]);
    if (!outcome) {
      // Docker drains its attach streams after the container stops. Keep the
      // client alive for that drain, even when the measurement has expired.
      await container.stop().catch(() => undefined);
      const drained = Promise.withResolvers<null>();
      const timer = setTimeout(() => drained.resolve(null), drainTimeoutMs);
      try {
        if (!await Promise.race([finished, drained.promise])) {
          child.kill("SIGKILL");
          capture.abort();
          await finished;
        }
      } finally {
        clearTimeout(timer);
        await container.remove().catch(() => undefined);
      }
      writeFileSync(logFd, `\n[candidate artifact] ${failure.text}\n`);
      return { report: null, failure };
    }
    const [exitCode, reportOutput] = outcome;
    try {
      const report = parseCandidatePerformanceReport(reportOutput);
      if (exitCode === 0 || !report.ok) return { report };
    } catch { /* Progress and partial load checkpoints cannot supply a verdict. */ }
    return { report: null, failure: unreadable };
  } finally {
    deadline.removeEventListener("abort", onDeadline);
    closeSync(logFd);
  }
}

async function runImage(image: GateImage, confirm: boolean, output: string): Promise<Measurement> {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const duration = () => Math.max(0, Math.round(performance.now() - started));
  if (!await awaitCandidateLoadPreflight(confirm ? 0 : PREFLIGHT_TIMEOUT_MS)) {
    return { startedAt, durationMs: duration(), preflightTimedOut: true, report: null };
  }
  const name = `candidate-evidence-${randomUUID()}`;
  const result = await runArtifactScenario(candidatePerformanceDockerArgs(image.id, [
    "--name", name, "--cpus", String(QUOTA.cpus), "--memory", `${QUOTA.memoryGiB}g`, "--memory-swap", `${QUOTA.memoryGiB}g`,
    "-e", "LLV_CANDIDATE_PERFORMANCE_PROGRESS=1",
  ]), output, {
    stop: () => command(["docker", "container", "stop", "--time", "0", name], SCENARIO_CLEANUP_TIMEOUT_MS),
    remove: () => command(["docker", "container", "rm", "--force", name], SCENARIO_CLEANUP_TIMEOUT_MS),
  });
  return { startedAt, durationMs: duration(), ...result };
}

function producerFromEnvironment(): CandidateArtifactProducer {
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_EVENT_NAME, GITHUB_REF } = process.env;
  if (!GITHUB_REF || !["push", "workflow_dispatch", "pull_request"].includes(GITHUB_EVENT_NAME ?? "")
    || !Number.isSafeInteger(Number(GITHUB_RUN_ID)) || !Number.isSafeInteger(Number(GITHUB_RUN_ATTEMPT))
    || Number(GITHUB_RUN_ID) < 1 || Number(GITHUB_RUN_ATTEMPT) < 1) throw new Error("invalid artifact producer environment");
  return {
    path: CANDIDATE_ARTIFACT_WORKFLOW, runId: Number(GITHUB_RUN_ID), runAttempt: Number(GITHUB_RUN_ATTEMPT),
    event: GITHUB_EVENT_NAME as CandidateArtifactProducer["event"], ref: GITHUB_REF,
  };
}

export function canReuseCandidateArtifact(event: CandidateArtifactProducer["event"], existing: CandidateArtifactVerdict): boolean {
  return existing.state === "pass" && (event === "push"
    || (event === "workflow_dispatch" && existing.evidence.verdict === "pass"));
}

export async function publishCandidateArtifact(
  repository: string, token: string, evidence: CandidateArtifactEvidence, text: string, fetcher: typeof fetch = fetch,
): Promise<void> {
  const conclusion = evidence.verdict === "pass" ? "success" : "failure";
  await candidateArtifactGitHub(fetcher, repository, "/check-runs", token, {
    name: CANDIDATE_ARTIFACT_CHECK,
    head_sha: evidence.artifact.revision,
    external_id: candidateArtifactExternalId(evidence.producer),
    details_url: `https://github.com/${repository}/actions/runs/${evidence.producer.runId}/attempts/${evidence.producer.runAttempt}`,
    status: "completed", conclusion, output: { title: "Candidate artifact performance", summary: evidence.detail, text },
  });
}

async function main(): Promise<void> {
  const producer = producerFromEnvironment();
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, RUNNER_TEMP: scratch } = process.env;
  if (!repository || !scratch || (producer.event !== "pull_request" && !token)) throw new Error("missing CI artifact environment");
  const requested = process.env.CANDIDATE_MEASUREMENT_REVISION || await git("rev-parse", "HEAD");
  const binding = await candidateBinding(requested);
  if (producer.event !== "pull_request") {
    if (producer.ref !== "refs/heads/main" && (producer.event !== "push" || !producer.ref.startsWith("refs/tags/v"))) {
      throw new Error("artifact evidence must be produced from main or a release tag on main");
    }
    await git("merge-base", "--is-ancestor", binding.revision, "refs/remotes/origin/main");
    if (producer.event === "push" && requested !== await git("rev-parse", "HEAD")) throw new Error("push artifact must match the checked-out commit");
  }
  const read = (target: CandidateArtifactBinding) => readCandidateArtifactEvidence(repository, target, fetch, { token, pendingLookup: false });
  if (producer.event !== "pull_request" && canReuseCandidateArtifact(producer.event, await read(binding))) {
    console.log("Passing evidence already exists for this artifact.");
    return;
  }
  const output = path.join(scratch, "candidate-evidence");
  mkdirSync(output, { recursive: true });
  const cpuStartFile = path.join(scratch, "candidate-job-cpu.start");
  const cpuStart = readRunnerCpuSnapshot(cpuStartFile);
  const image = await buildImage(binding, scratch);
  const conditions: CandidateArtifactConditions = {
    arch: arch(), cpus: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30),
    runnerImage: process.env.ImageVersion ?? "unknown", cpuModel: cpus()[0]?.model ?? "unknown",
    kernel: release(), docker: await command(["docker", "--version"]),
    bun: await command(["docker", "run", "--rm", "--network", "none", "--entrypoint", "/usr/local/bin/bun-container", image.id, "--version"]),
    chromium: await command(["docker", "run", "--rm", "--network", "none", "--entrypoint", "/usr/bin/chromium", image.id, "--version"]),
    quota: QUOTA,
  };
  let sequence = 0;
  // The workflow records its start before checkout. Leave five minutes for publication and cleanup.
  let confirmationDeadline = 0;
  try { confirmationDeadline = statSync(cpuStartFile).mtimeMs + 145 * 60_000; }
  catch { /* Without a workflow start time, there is no confirmation budget. */ }
  const measured = await measureCandidateArtifact(image, {
    confirmationFits: durationMs => Date.now() + durationMs < confirmationDeadline,
    run: (built, confirm) => runImage(built, confirm, path.join(output, `attempt-${++sequence}.log`)),
    async base(version) {
      const history = (await git("log", "--first-parent", "--max-count=21", "--format=%H %T", binding.revision)).split("\n").slice(1);
      const ancestors = history.map(line => {
        const [revision, tree] = line.split(" ");
        if (!revision || !tree || !REVISION.test(revision) || !REVISION.test(tree)) throw new Error("first-parent history is unreadable");
        return { revision, tree };
      });
      return nearestCandidateArtifactBase(ancestors, conditions, version, read);
    },
    async buildBase(revision) { return buildImage(await candidateBinding(revision), scratch, false); },
  });
  const cpuEnd = readRunnerCpuSnapshot("/proc/stat");
  const ticksPerSecond = Number(await command(["getconf", "CLK_TCK"]).catch(() => ""));
  const retained = retainArtifactRunnerCpu(measured, cpuStart, cpuEnd, ticksPerSecond);
  const scenario = measured.final?.report.scenario ?? CANDIDATE_PERFORMANCE_SCENARIO;
  const evidence: CandidateArtifactEvidence = {
    schema: 1, artifact: { ...binding, image, arch: conditions.arch },
    scenario: { ...scenario, harnessDigest: await harnessDigest(binding.revision) },
    producer, conditions, loadLimits: CANDIDATE_LOAD_LIMITS,
    ...retained, detail: retained.detail.replace(/[\r\n]+/g, " ").slice(0, 2_000),
  };
  const text = JSON.stringify(evidence);
  const roundtrip = candidateArtifactVerdict(parseCandidateArtifactEvidence(text), binding);
  if (evidence.verdict === "pass" && roundtrip.state !== "pass") throw new Error(roundtrip.detail);
  writeFileSync(path.join(output, "evidence.json"), text + "\n");
  console.log(`${evidence.detail}\nRunner CPU-seconds: ${evidence.cpu.runnerSeconds?.toFixed(2) ?? "unavailable"}`);
  if (producer.event !== "pull_request" && token) await publishCandidateArtifact(repository, token, evidence, text);
  if (evidence.verdict !== "pass") process.exitCode = 1;
}

if (import.meta.main) await main();
