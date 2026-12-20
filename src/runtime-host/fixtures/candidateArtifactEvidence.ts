import { CANDIDATE_LOAD_LIMITS, type CandidateLoadSummary } from "../candidateLoadSampler";
import { CANDIDATE_PERFORMANCE_BOUNDS, CANDIDATE_PERFORMANCE_SCENARIO, type CandidatePerformanceEvidence } from "../candidatePerformance";
import { passingCandidatePerformanceMeasurements } from "./candidatePerformanceMeasurements";
import { candidatePerformanceTimings } from "../candidatePerformance";
import { candidateTimingVector } from "../candidatePerformanceMetrics";
import { CANDIDATE_ARTIFACT_WORKFLOW, type CandidateArtifactEvidence } from "../candidateArtifactEvidence";

export const clean: CandidateLoadSummary = {
  samples: 90, durationMs: 87_000, hostCpus: 4, containerCpuSeconds: 120,
  outsideCores: 0.2, stealPercent: 0, swapInMiBPerSecond: 0,
  hostMemoryFullMax: 0, containerMemoryFullMax: 0, preflightTimedOut: false,
};
export const binding = { revision: "a".repeat(40), tree: "b".repeat(40) };
export function passingReport(load = clean): CandidatePerformanceEvidence {
  return {
    checkedAt: "2026-01-01T00:00:00.000Z", runtime: "bun", scenario: CANDIDATE_PERFORMANCE_SCENARIO,
    bounds: CANDIDATE_PERFORMANCE_BOUNDS, measurements: passingCandidatePerformanceMeasurements(),
    ok: true, breaches: [], load, cpu: load.containerCpuSeconds,
  };
}
export function passingArtifact(): CandidateArtifactEvidence {
  const report = passingReport();
  return {
    schema: 1,
    artifact: { ...binding, arch: "x64", image: { id: `sha256:${"a".repeat(64)}`, revisionLabel: binding.revision } },
    scenario: { ...CANDIDATE_PERFORMANCE_SCENARIO, harnessDigest: `sha256:${"b".repeat(64)}` },
    producer: { path: CANDIDATE_ARTIFACT_WORKFLOW, runId: 31, runAttempt: 2, ref: "refs/heads/main", event: "push" },
    conditions: { runnerImage: "ubuntu", cpus: 4, memoryGiB: 16, arch: "x64", cpuModel: "test",
      kernel: "linux", docker: "docker", bun: "bun", chromium: "chromium", quota: { cpus: 4, memoryGiB: 12, network: "none" } },
    loadLimits: CANDIDATE_LOAD_LIMITS,
    attempts: [{ phase: "initial", startedAt: report.checkedAt, durationMs: clean.durationMs, load: clean, spoiled: false, signals: [], breaches: [], cpu: report.cpu!, timings: candidateTimingVector(candidatePerformanceTimings(report.measurements!)) }],
    final: { report, load: clean }, base: null, confirmation: null, comparison: { notes: [], regressions: [] },
    verdict: "pass", detail: "passed", cpu: { runnerSeconds: 160, containerSeconds: [report.cpu!] },
  };
}

export function publishedBoardRegression(candidate = 18_412, repeat = 19_103, pairs = 1) {
  const evidence = passingArtifact();
  const metric = "browser board drawn";
  const base = 16_886;
  const initial = evidence.attempts[0]!;
  evidence.final!.report.measurements!.browser!.readyMaxMs = candidate;
  initial.timings![metric] = candidate;
  evidence.base = { revision: "d".repeat(40), runId: 2, scenarioVersion: evidence.scenario.version,
    timings: { ...initial.timings, [metric]: base } };
  evidence.confirmation = {
    base: { timings: { ...initial.timings, [metric]: 17_445 }, load: clean },
    candidate: { timings: { ...initial.timings, [metric]: repeat }, load: clean },
  };
  for (let index = 0; index < pairs; index++) {
    evidence.attempts.push(
      { ...initial, phase: "confirmation-base", ...evidence.confirmation.base },
      { ...initial, phase: "confirmation-candidate", ...evidence.confirmation.candidate },
    );
    evidence.cpu.containerSeconds.push(initial.cpu, initial.cpu);
  }
  evidence.verdict = "regression";
  evidence.comparison.regressions = [{ metric, class: "wait", base, candidate, ratio: candidate / base, increase: candidate - base }];
  evidence.detail = `confirmed artifact regression: ${metric} ${candidate}ms against ${base}ms`;
  return evidence;
}
