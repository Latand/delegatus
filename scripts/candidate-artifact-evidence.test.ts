import { expect, test } from "bun:test";
import { binding, clean, passingArtifact, passingReport } from "../src/runtime-host/fixtures/candidateArtifactEvidence";
import { measureCandidateArtifact, nearestCandidateArtifactBase, type Measurement } from "./candidate-artifact-evidence";
import type { CandidateArtifactEvidence } from "../src/runtime-host/candidateArtifactEvidence";

const image = passingArtifact().artifact.image;
const baseImage = { ...image, revisionLabel: "c".repeat(40) };
const reading = (report = passingReport()): Measurement => ({
  startedAt: report.checkedAt, durationMs: 90_000, report,
});
const base = {
  revision: baseImage.revisionLabel, scenarioVersion: 1, runId: 3,
  timings: { "Viewer event-loop delay max": 180 },
};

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

test("three spoiled runs stay inconclusive, and state loss refuses immediately under the same load", async () => {
  const noisy = passingReport({ ...clean, stealPercent: 14 });
  const run = async () => reading(noisy);
  const base = async (): Promise<null> => { throw new Error("an unusable reading cannot be compared"); };
  const buildBase = async () => { throw new Error("an unusable reading cannot start a build"); };
  const retries = await measureCandidateArtifact(image, { run, base, buildBase });
  expect(retries.verdict).toBe("spoiled");
  expect(retries.final).toBeNull();
  expect(retries.attempts.map(({ spoiled }) => spoiled)).toEqual([true, true, true]);
  noisy.measurements!.workers.lostProgress = 1;
  const decisive = await measureCandidateArtifact(image, { run, base, buildBase });
  expect(decisive).toMatchObject({ verdict: "failed", attempts: [{ spoiled: false, breaches: [{ kind: "state" }] }] });
});

test("a confirmation compares the same metric on a fresh base and candidate", async () => {
  for (const [repeat, expected] of [[410, "regression"], [270, "pass"]] as const) {
    const measurements = [420, 200, repeat];
    const seen: string[] = [];
    const result = await measureCandidateArtifact(image, {
      run: async (member, confirm) => {
        seen.push(`${member.revisionLabel}:${confirm}`);
        const report = passingReport();
        report.measurements!.eventLoop.maxMs = measurements.shift()!;
        return reading(report);
      },
      base: async () => base,
      buildBase: async revision => {
        expect(revision).toBe(base.revision);
        return baseImage;
      },
    });
    expect(seen).toEqual([`${image.revisionLabel}:false`, `${baseImage.revisionLabel}:true`, `${image.revisionLabel}:true`]);
    expect(result.verdict).toBe(expected);
    expect(result.attempts).toHaveLength(3);
    expect(result.confirmation?.candidate.timings["Viewer event-loop delay max"]).toBe(repeat);
  }
});

test("a spoiled confirmation retries the whole matched pair and records both readings", async () => {
  const values = [420, 200, 200, 200, 250];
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
  expect(seen).toEqual([`${image.revisionLabel}:false`, `${baseImage.revisionLabel}:true`, `${image.revisionLabel}:true`, `${baseImage.revisionLabel}:true`, `${image.revisionLabel}:true`]);
  expect(result.verdict).toBe("pass");
  expect(result.attempts).toHaveLength(5);
  expect(result.attempts[2]).toMatchObject({ spoiled: true, signals: expect.arrayContaining([expect.stringContaining("CPU steal")]) });
  expect(result.confirmation?.candidate.timings["Viewer event-loop delay max"]).toBe(250);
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
    return { state: "pass" as const, evidence };
  };
  const conditions = passingArtifact().conditions;
  expect(await nearestCandidateArtifactBase(ancestors, conditions, 1, read)).toMatchObject({ revision: ancestors[3]?.revision });
  expect(visited).toEqual(["c", "d", "e", "f"]);
  expect(await nearestCandidateArtifactBase(ancestors.slice(0, 3), conditions, 1, read)).toBeNull();
});
