import { expect, test } from "bun:test";
import { binding, clean, passingArtifact, passingReport, publishedBoardRegression } from "../src/runtime-host/fixtures/candidateArtifactEvidence";
import {
  canReuseCandidateArtifact, measureCandidateArtifact, nearestCandidateArtifactBase, publishCandidateArtifact,
  retainArtifactRunnerCpu, type Measurement,
} from "./candidate-artifact-evidence";
import { CANDIDATE_ARTIFACT_CHECK, candidateArtifactVerdict, parseCandidateArtifactEvidence, type CandidateArtifactEvidence } from "../src/runtime-host/candidateArtifactEvidence";

const image = passingArtifact().artifact.image;
const baseImage = { ...image, revisionLabel: "c".repeat(40) };
const reading = (report = passingReport()): Measurement => ({
  startedAt: report.checkedAt, durationMs: 90_000, report,
});
const base = {
  revision: baseImage.revisionLabel, scenarioVersion: 1, runId: 3,
  timings: { "Viewer event-loop delay max": 180 },
};
function runnerCpuSnapshot(user: number, steal: number | null): string {
  const aggregate = `cpu ${user} 0 30 100 0 5 5`;
  return `${aggregate}${steal === null ? "" : ` ${steal}`}\ncpu0 10 0 3 10 0 0 0 0\n`;
}

test("an explicit dispatch remeasures a published 9% regression that the reader accepts", () => {
  const published = publishedBoardRegression();
  const existing = candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(published)), binding);
  expect(existing).toMatchObject({ state: "pass", evidence: { verdict: "regression" } });
  expect(canReuseCandidateArtifact("workflow_dispatch", existing)).toBe(false);
  expect(canReuseCandidateArtifact("push", existing)).toBe(true);
});

test("a fresh passing dispatch measurement publishes a successful check for the requested revision", async () => {
  const measured = await measureCandidateArtifact(image, {
    run: async () => reading(), base: async () => null, buildBase: async () => { throw new Error("unexpected confirmation"); },
  });
  const evidence = { ...passingArtifact(), ...retainArtifactRunnerCpu(measured, runnerCpuSnapshot(100, 0), runnerCpuSnapshot(350, 0), 100) };
  expect(evidence.cpu).toEqual({ runnerSeconds: 2.5, containerSeconds: [clean.containerCpuSeconds] });
  evidence.producer = { ...evidence.producer, event: "workflow_dispatch", runId: 32, runAttempt: 1 };
  const requests: Request[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({});
  }) as typeof fetch;
  await publishCandidateArtifact("example/repo", "fixture", evidence, JSON.stringify(evidence), fetcher);
  expect(requests).toHaveLength(1);
  const request = requests[0]!;
  expect(request.method).toBe("POST");
  expect(new URL(request.url).pathname).toBe("/repos/example/repo/check-runs");
  const check = await request.json() as { output: { text: string } };
  expect(check).toMatchObject({
    name: CANDIDATE_ARTIFACT_CHECK, head_sha: binding.revision, external_id: "candidate-performance:32:1",
    status: "completed", conclusion: "success",
  });
  const published = parseCandidateArtifactEvidence(check.output.text);
  expect(published).toEqual(evidence);
  expect(candidateArtifactVerdict(published, binding).state).toBe("pass");
});

test("an explicit dispatch reuses a validated producer pass", () => {
  const existing = candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(passingArtifact())), binding);
  expect(canReuseCandidateArtifact("workflow_dispatch", existing)).toBe(true);
});

test.each([["starting"], ["ending"]] as const)("incomplete %s runner accounting retains and publishes the missing sensor", async position => {
  const measured = await measureCandidateArtifact(image, {
    run: async () => reading(passingReport({ ...clean, stealPercent: null })),
    base: async () => { throw new Error("a missing sensor cannot be compared"); },
    buildBase: async () => { throw new Error("a missing sensor cannot start a build"); },
  });
  const start = runnerCpuSnapshot(100, position === "starting" ? null : 0);
  const end = runnerCpuSnapshot(350, position === "ending" ? null : 0);
  const evidence = { ...passingArtifact(), ...retainArtifactRunnerCpu(measured, start, end, 100) };
  const runnerIssue = `the artifact job's ${position} /proc/stat CPU counters are missing or incomplete`;
  expect(evidence).toMatchObject({
    verdict: "missing-load",
    detail: `artifact measurement inconclusive: missing load sensors (stealPercent) (${runnerIssue})`,
    cpu: { runnerSeconds: null, runnerIssue, containerSeconds: [120, 120, 120] },
  });
  const text = JSON.stringify(evidence);
  const parsed = parseCandidateArtifactEvidence(text);
  expect(parsed).toEqual(evidence);
  expect(candidateArtifactVerdict(parsed, binding)).toMatchObject({
    state: "refused", detail: expect.stringContaining(evidence.detail),
  });
  const checks: unknown[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    checks.push(JSON.parse(String(init.body)));
    return Response.json({});
  }) as typeof fetch;
  await publishCandidateArtifact("example/repo", "fixture", evidence, text, fetcher);
  expect(checks).toEqual([expect.objectContaining({
    conclusion: "failure", output: { title: "Candidate artifact performance", summary: evidence.detail, text },
  })]);
});

test.each([
  [350, 0, "the artifact job could not read CLK_TCK"],
  [50, 100, "the artifact job's /proc/stat busy CPU counter went backwards"],
] as const)("incomplete runner accounting (%s ticks at %s Hz) refuses an otherwise passing measurement", (endUser, clock, detail) => {
  const passing = passingArtifact();
  const evidence = { ...passing, ...retainArtifactRunnerCpu(passing, runnerCpuSnapshot(100, 0), runnerCpuSnapshot(endUser, 0), clock) };
  expect(evidence).toMatchObject({
    verdict: "failed", detail, cpu: { runnerSeconds: null },
  });
  expect(candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(evidence)), binding).state).toBe("refused");
  expect(() => parseCandidateArtifactEvidence(JSON.stringify({ ...evidence, verdict: "pass" }))).toThrow("at cpu");
});

test("a spoiled deadline is repeated and every attempt retains its CPU", async () => {
  const noisy = passingReport({ ...clean, stealPercent: 14, containerCpuSeconds: 99 });
  noisy.measurements!.runtimeTimeouts = 1;
  const runs = [reading(noisy), reading()];
  const result = await measureCandidateArtifact(image, {
    run: async () => runs.shift()!, base: async () => null, buildBase: async () => { throw new Error("no base build expected"); },
  });
  expect(result.verdict).toBe("pass");
  expect(result.attempts).toMatchObject([
    { spoiled: true, cpu: 99, breaches: [{ kind: "deadline", text: "1 runtime timeout(s)" }] },
    { spoiled: false, cpu: clean.containerCpuSeconds, breaches: [] },
  ]);
});

test("three deadline attempts without reports retain null load and refuse deployment", async () => {
  const result = await measureCandidateArtifact(image, {
    run: async () => ({
      startedAt: "2026-12-10T00:00:00.000Z", durationMs: 600_000, report: null,
      failure: { kind: "deadline", text: "the artifact scenario reached its deadline" },
    }),
    base: async () => { throw new Error("a missing report cannot be compared"); },
    buildBase: async () => { throw new Error("a missing report cannot start a build"); },
  });

  const detail = "artifact measurement inconclusive: missing load summary (the artifact scenario reached its deadline)";
  expect(result).toMatchObject({ verdict: "missing-load", final: null, detail });
  expect(result.attempts).toHaveLength(3);
  for (const attempt of result.attempts) {
    expect(attempt).toMatchObject({
      spoiled: false, load: null, cpu: null, missingSensors: ["load summary"], signals: [], breaches: [{ kind: "deadline" }],
    });
  }
  expect(deployEvidence(result)).toMatchObject({ state: "refused", detail: expect.stringContaining(detail) });
});

test.each([["containerCpuSeconds"], ["outsideCores"], ["stealPercent"], ["swapInMiBPerSecond"]] as const)(
  "missing %s keeps the artifact measurement inconclusive",
  async sensor => {
    const load = { ...clean, [sensor]: null };
    const result = await measureCandidateArtifact(image, {
      run: async () => reading(passingReport(load)),
      base: async () => { throw new Error("a missing sensor cannot be compared"); },
      buildBase: async () => { throw new Error("a missing sensor cannot start a build"); },
    });
    const detail = `artifact measurement inconclusive: missing load sensors (${sensor})`;
    expect(result).toMatchObject({ verdict: "missing-load", final: null, detail });
    expect(result.attempts).toHaveLength(3);
    for (const attempt of result.attempts) {
      expect(attempt).toMatchObject({ load, spoiled: false, missingSensors: [sensor], signals: [] });
    }
    expect(deployEvidence(result)).toMatchObject({ state: "refused", detail: expect.stringContaining(detail) });
  },
);

test("missing host CPU keeps the other measurements and any measured outside load", async () => {
  const load = { ...clean, hostCpus: 0, outsideCores: null, stealPercent: null, swapInMiBPerSecond: 2 };
  const result = await measureCandidateArtifact(image, {
    run: async () => reading(passingReport(load)),
    base: async () => { throw new Error("a missing sensor cannot be compared"); },
    buildBase: async () => { throw new Error("a missing sensor cannot start a build"); },
  });
  const detail = "artifact measurement inconclusive: missing load sensors (outsideCores, stealPercent) (swap-in averaged 2.00 MiB/s)";
  expect(result).toMatchObject({ verdict: "missing-load", final: null, detail });
  expect(result.attempts[0]).toMatchObject({
    load, spoiled: true, missingSensors: ["outsideCores", "stealPercent"], signals: ["swap-in averaged 2.00 MiB/s"],
  });
  expect(deployEvidence(result)).toMatchObject({ state: "refused", detail: expect.stringContaining(detail) });
});

test("three spoiled runs stay inconclusive, and state loss refuses immediately under the same load", async () => {
  const noisy = passingReport({ ...clean, stealPercent: 14 });
  const run = async () => reading(noisy);
  const base = async (): Promise<null> => { throw new Error("an unusable reading cannot be compared"); };
  const buildBase = async () => { throw new Error("an unusable reading cannot start a build"); };
  const retries = await measureCandidateArtifact(image, { run, base, buildBase });
  expect(retries).toMatchObject({
    verdict: "spoiled", final: null,
    detail: "artifact measurement inconclusive: spoiled by outside load (CPU steal averaged 14.0%)",
  });
  expect(retries.attempts.map(({ spoiled }) => spoiled)).toEqual([true, true, true]);
  noisy.measurements!.workers.lostProgress = 1;
  const decisive = await measureCandidateArtifact(image, { run, base, buildBase });
  expect(decisive).toMatchObject({ verdict: "failed", attempts: [{ spoiled: false, breaches: [{ kind: "state" }] }] });
  noisy.load = { ...clean, stealPercent: null };
  const missing = await measureCandidateArtifact(image, { run, base, buildBase });
  expect(missing).toMatchObject({
    verdict: "failed", attempts: [{ spoiled: false, missingSensors: ["stealPercent"], breaches: [{ kind: "state" }] }],
  });
});

test("a preflight timeout has a pressure signal without a missing sensor", async () => {
  const result = await measureCandidateArtifact(image, {
    run: async () => ({ ...reading(), report: null, preflightTimedOut: true }),
    base: async () => { throw new Error("preflight cannot be compared"); },
    buildBase: async () => { throw new Error("preflight cannot start a build"); },
  });
  expect(result).toMatchObject({
    verdict: "spoiled", detail: "artifact measurement inconclusive: spoiled by outside load (CPU pressure did not clear before measurement)",
  });
  expect(result.attempts[0]?.missingSensors).toBeUndefined();
  expect(deployEvidence(result).state).toBe("refused");
});

const loopMetric = "Viewer event-loop delay max";
function loopReading(value: number): Measurement {
  const report = passingReport();
  report.measurements!.eventLoop.maxMs = value;
  return reading(report);
}

function deployEvidence(result: Awaited<ReturnType<typeof measureCandidateArtifact>>) {
  const evidence = {
    ...passingArtifact(), ...result,
    cpu: { runnerSeconds: 200, containerSeconds: result.attempts.map(attempt => attempt.cpu) },
  };
  return candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(evidence)), binding);
}

test("the board's 9% line miss and an imperceptible doubling pass with notes in CI and at deployment", async () => {
  const report = passingReport();
  report.measurements!.browser!.readyMaxMs = 18_412;
  report.measurements!.eventLoop.maxMs = 80;
  const result = await measureCandidateArtifact(image, {
    run: async () => reading(report),
    base: async () => ({ ...base, timings: { "browser board drawn": 16_886, [loopMetric]: 40 } }),
    buildBase: async () => { throw new Error("unexpected confirmation"); },
  });
  const notes = expect.arrayContaining([
    expect.objectContaining({ metric: "browser board drawn", base: 16_886, candidate: 18_412 }),
    expect.objectContaining({ metric: loopMetric, ratio: 2, increase: 40 }),
  ]);
  expect(result).toMatchObject({ verdict: "pass", comparison: { notes, regressions: [] } });
  expect(deployEvidence(result)).toMatchObject({ state: "pass", notes });
});

test("three fresh paired ratios distinguish a perceptible doubling from one noisy doubling", async () => {
  for (const [last, expected] of [[400, "regression"], [399, "pass"]] as const) {
    // Vary the base so the median of ratios cannot be replaced with a ratio of medians.
    const measurements = [360, 100, 200, 400, 350, 200, last];
    const seen: string[] = [];
    const result = await measureCandidateArtifact(image, {
      run: async (member, confirm) => {
        seen.push(confirm ? member.revisionLabel : "initial");
        return loopReading(measurements.shift()!);
      },
      base: async () => base,
      buildBase: async revision => {
        expect(revision).toBe(base.revision);
        return baseImage;
      },
    });
    const order = [baseImage.revisionLabel, image.revisionLabel];
    expect(seen).toEqual(["initial", ...order, ...order, ...order]);
    expect(result.verdict).toBe(expected);
    // The incumbent independently judges the raw attempts even if a producer claims a pass.
    const deploy = deployEvidence({ ...result, verdict: "pass" });
    if (expected === "regression") {
      expect(deploy).toMatchObject({ state: "refused", detail: expect.stringContaining("artifact timing regression") });
    } else {
      expect(result.comparison.notes).toContainEqual(expect.objectContaining({ metric: loopMetric, ratio: 2 }));
      expect(deploy.state).toBe("pass");
    }
  }
});

test("a spoiled confirmation retries the whole matched pair and records both readings", async () => {
  const values = [420, 200, 200, 200, 250, 100, 201, 300, 350];
  const seen: string[] = [];
  const result = await measureCandidateArtifact(image, {
    run: async (member, confirm) => {
      seen.push(`${member.revisionLabel}:${confirm}`);
      const report = passingReport();
      report.measurements!.eventLoop.maxMs = values.shift()!;
      const load = confirm && seen.length === 3 ? { ...clean, stealPercent: 14 } : clean;
      report.load = load;
      report.cpu = load.containerCpuSeconds;
      return reading(report);
    },
    base: async () => base,
    buildBase: async () => baseImage,
  });
  const order = [`${baseImage.revisionLabel}:true`, `${image.revisionLabel}:true`];
  expect(seen).toEqual([`${image.revisionLabel}:false`, ...order, ...order, ...order, ...order]);
  expect(result.verdict).toBe("pass");
  expect(result.attempts[2]).toMatchObject({ spoiled: true, signals: expect.arrayContaining([expect.stringContaining("CPU steal")]) });
  expect(deployEvidence(result).state).toBe("pass");
});

test("a spoiled retry, a confirmation breach and an exhausted workflow budget keep their causes", async () => {
  const spoiled = reading(passingReport({ ...clean, stealPercent: 14 }));
  const broken = passingReport();
  broken.measurements!.workers.lostProgress = 1;
  for (const [repeats, fits, verdict, reason] of [
    [[spoiled, spoiled], true, "spoiled", "inconclusive after retry"],
    [[reading(passingReport({ ...clean, stealPercent: null })), reading(passingReport({ ...clean, stealPercent: null }))],
      true, "missing-load", "inconclusive after retry: missing load sensors (stealPercent)"],
    [[reading(broken)], true, "failed", "confirmation failed"],
    [[], false, "spoiled", "workflow time budget"],
  ] as const) {
    const runs = [loopReading(420), ...repeats];
    const result = await measureCandidateArtifact(image, {
      run: async () => runs.shift()!, base: async () => base, buildBase: async () => baseImage,
      confirmationFits: () => fits,
    });
    expect(result).toMatchObject({ verdict, detail: expect.stringContaining(reason) });
    expect(runs).toHaveLength(0);
    expect(deployEvidence(result).state).toBe("refused");
  }
});

test("confirmation names the missing base sensor when its retry exceeds the workflow budget", async () => {
  let budgetChecks = 0;
  const seen: string[] = [];
  const result = await measureCandidateArtifact(image, {
    run: async (member, confirm) => {
      seen.push(member.revisionLabel);
      return confirm ? reading(passingReport({ ...clean, stealPercent: null })) : loopReading(420);
    },
    base: async () => base,
    buildBase: async () => baseImage,
    confirmationFits: () => ++budgetChecks <= 2,
  });
  expect(seen).toEqual([image.revisionLabel, baseImage.revisionLabel]);
  expect(budgetChecks).toBe(3);
  expect(result).toMatchObject({
    verdict: "missing-load",
    detail: "artifact confirmation inconclusive: missing load sensors (stealPercent). The workflow time budget prevented a retry.",
    confirmation: null,
  });
  expect(result.attempts[1]).toMatchObject({
    phase: "confirmation-base", spoiled: false, signals: [], missingSensors: ["stealPercent"],
  });
  expect(deployEvidence(result)).toMatchObject({ state: "refused", detail: expect.stringContaining(result.detail) });
});

test("a failed, older-scenario or different-runner ancestor is skipped in order", async () => {
  const ancestors = ["c", "d", "e", "f"].map(hex => ({ ...binding, revision: hex.repeat(40) }));
  const visited: string[] = [];
  const read = async (item: typeof binding) => {
    visited.push(item.revision[0]!);
    if (item.revision === ancestors[0]?.revision) return { state: "refused" as const, detail: "failed" };
    const evidence: CandidateArtifactEvidence = passingArtifact();
    if (item.revision === ancestors[1]?.revision) evidence.scenario.version++;
    if (item.revision === ancestors[2]?.revision) evidence.conditions.memoryGiB--;
    return { state: "pass" as const, evidence, notes: [] };
  };
  const conditions = passingArtifact().conditions;
  expect(await nearestCandidateArtifactBase(ancestors, conditions, 1, read)).toMatchObject({ revision: ancestors[3]?.revision });
  expect(visited).toEqual(["c", "d", "e", "f"]);
  expect(await nearestCandidateArtifactBase(ancestors.slice(0, 3), conditions, 1, read)).toBeNull();
});
