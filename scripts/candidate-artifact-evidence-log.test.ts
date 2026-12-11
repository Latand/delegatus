import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { candidateArtifactVerdict, parseCandidateArtifactEvidence } from "../src/runtime-host/candidateArtifactEvidence";
import { CANDIDATE_PERFORMANCE_REPORT_PREFIX } from "../src/runtime-host/candidatePerformance";
import { binding, clean, passingArtifact, passingReport } from "../src/runtime-host/fixtures/candidateArtifactEvidence";
import { measureCandidateArtifact, runArtifactScenario } from "./candidate-artifact-evidence";

const partialLoadLine = `[candidate performance] partial load ${JSON.stringify({ ...clean, partial: true })}\n`;
const finalReportLine = () => CANDIDATE_PERFORMANCE_REPORT_PREFIX + JSON.stringify(passingReport()) + "\n";

test("the attempt log retains both streams and a partial load checkpoint after the deadline", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "candidate-attempt-"));
  const log = path.join(directory, "attempt-1.log");
  const ready = path.join(directory, "ready");
  const deadline = new AbortController();
  // The child acknowledges both writes before the test delivers the deadline.
  const watcher = watch(directory, () => { if (existsSync(ready)) deadline.abort(); });
  try {
    const code = `
      const { writeFileSync, writeSync } = require("node:fs");
      writeSync(1, ${JSON.stringify("[candidate performance] phase pre-upgrade delivery census\n" + partialLoadLine + finalReportLine())});
      writeSync(2, ${JSON.stringify("scenario stderr\n")});
      writeFileSync(${JSON.stringify(ready)}, "");
      setInterval(() => {}, 1_000);
    `;
    const removed: string[] = [];
    const scenario = await runArtifactScenario([process.execPath, "-e", code], log, async () => {
      removed.push("container");
    }, AbortSignal.any([deadline.signal, AbortSignal.timeout(5_000)]));
    expect(deadline.signal.aborted).toBe(true);
    expect(removed).toEqual(["container"]);
    expect(scenario).toEqual({
      report: null, failure: { kind: "deadline", text: "the artifact scenario reached its deadline" },
    });
    const saved = readFileSync(log, "utf8");
    expect(saved).toContain("[candidate performance] phase pre-upgrade delivery census\n");
    expect(saved).toContain(partialLoadLine);
    expect(saved).toContain(finalReportLine());
    expect(saved).toContain("scenario stderr\n");
    expect(saved).toEndWith("[candidate artifact] the artifact scenario reached its deadline\n");
    const artifact = passingArtifact();
    const result = await measureCandidateArtifact(artifact.artifact.image, {
      run: async () => ({ startedAt: "2026-01-01T00:00:00Z", durationMs: 600_000, ...scenario }),
      base: async () => { throw new Error("a timed-out report cannot be compared"); },
      buildBase: async () => { throw new Error("a timed-out report cannot start a build"); },
    });
    expect(result.final).toBeNull();
    const evidence = parseCandidateArtifactEvidence(JSON.stringify({
      ...artifact, ...result,
      cpu: { runnerSeconds: 100, containerSeconds: result.attempts.map(({ cpu }) => cpu) },
    }));
    expect(candidateArtifactVerdict(evidence, binding).state).toBe("refused");
  } finally {
    watcher.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);

test("only the final report marker supplies a reading on normal exit", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "candidate-report-"));
  let removed = false;
  try {
    const run = (output: string) => runArtifactScenario(
      [process.execPath, "-e", `require("node:fs").writeSync(1, ${JSON.stringify(output)})`],
      path.join(directory, "attempt-1.log"), async () => { removed = true; }, AbortSignal.timeout(5_000),
    );
    expect(await run(partialLoadLine)).toMatchObject({ report: null, failure: { kind: "state" } });
    expect(await run(partialLoadLine + finalReportLine())).toMatchObject({ report: { ok: true, load: clean } });
    expect(removed).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);
