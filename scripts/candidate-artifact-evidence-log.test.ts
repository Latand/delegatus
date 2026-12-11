import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { candidateArtifactVerdict, parseCandidateArtifactEvidence } from "../src/runtime-host/candidateArtifactEvidence";
import { CANDIDATE_PERFORMANCE_REPORT_PREFIX } from "../src/runtime-host/candidatePerformance";
import { binding, clean, passingArtifact, passingReport, publishedBoardRegression } from "../src/runtime-host/fixtures/candidateArtifactEvidence";
import { measureCandidateArtifact, runArtifactScenario } from "./candidate-artifact-evidence";

const partial = { ...clean, partial: true };
const partialLoadLine = `[candidate performance] partial load ${JSON.stringify(partial)}\n`;
const censusLine = "[candidate performance] phase pre-upgrade delivery census\n";
const finalReportLine = (load = clean) => CANDIDATE_PERFORMANCE_REPORT_PREFIX + JSON.stringify(passingReport(load)) + "\n";

test.each(["drains", "stalls"] as const)("a timed-out attach that %s retains diagnostics and supplies no verdict", async drain => {
  const directory = mkdtempSync(path.join(tmpdir(), "candidate-attempt-"));
  const log = path.join(directory, "attempt-1.log");
  const ready = path.join(directory, "ready");
  const release = path.join(directory, "release-attach");
  const deadline = new AbortController();
  const watcher = watch(directory, () => {
    if (existsSync(ready) && readFileSync(log, "utf8").includes(censusLine)) deadline.abort();
  });
  let releaseAttach: ReturnType<typeof setImmediate> | undefined;
  try {
    const code = `
      const { existsSync, watch, writeFileSync, writeSync } = require("node:fs");
      const watcher = watch(${JSON.stringify(directory)}, () => {
        if (!existsSync(${JSON.stringify(release)})) return;
        watcher.close();
        writeSync(1, ${JSON.stringify(partialLoadLine + finalReportLine())});
        writeSync(2, "attach stderr tail\\n");
      });
      writeSync(1, ${JSON.stringify(censusLine)});
      writeSync(2, ${JSON.stringify("scenario stderr\n")});
      writeFileSync(${JSON.stringify(ready)}, "");
    `;
    const calls: string[] = [];
    let beforeRemoval = "";
    const scenario = await runArtifactScenario([process.execPath, "-e", code], log, {
      async stop() {
        calls.push("stop");
        // Simulate frames that the attach client can relay only after stop returns.
        if (drain === "drains") releaseAttach = setImmediate(() => writeFileSync(release, ""));
        else throw new Error("stop failed");
      },
      async remove() {
        calls.push("remove");
        beforeRemoval = readFileSync(log, "utf8");
      },
    }, AbortSignal.any([deadline.signal, AbortSignal.timeout(5_000)]), drain === "stalls" ? 0 : undefined);
    expect(deadline.signal.aborted).toBe(true);
    expect(calls).toEqual(["stop", "remove"]);
    expect(scenario).toEqual({
      report: null, failure: { kind: "deadline", text: "the artifact scenario reached its deadline" },
    });
    expect(beforeRemoval).toContain(censusLine);
    expect(beforeRemoval).toContain("scenario stderr\n");
    if (drain === "drains") {
      expect(beforeRemoval).toContain(partialLoadLine);
      expect(beforeRemoval).toContain(CANDIDATE_PERFORMANCE_REPORT_PREFIX);
      expect(beforeRemoval).toContain("attach stderr tail\n");
    }
    const saved = readFileSync(log, "utf8");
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
    clearImmediate(releaseAttach);
    watcher.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("the final stdout report controls a normal exit and fully populated partial load cannot pass", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "candidate-report-"));
  const log = path.join(directory, "attempt-1.log");
  const calls: string[] = [];
  const stderr = CANDIDATE_PERFORMANCE_REPORT_PREFIX + "{malformed\n";
  try {
    const run = (output: string) => runArtifactScenario(
      [process.execPath, "-e", `
        const { writeSync } = require("node:fs");
        writeSync(1, ${JSON.stringify(output)});
        writeSync(2, ${JSON.stringify(stderr)});
      `],
      log, { async stop() { calls.push("stop"); }, async remove() { calls.push("remove"); } }, AbortSignal.timeout(5_000),
    );
    expect(await run(partialLoadLine)).toMatchObject({ report: null, failure: { kind: "state" } });
    expect(await run(partialLoadLine + finalReportLine())).toMatchObject({ report: { ok: true, load: clean } });
    expect(readFileSync(log, "utf8")).toContain(stderr);
    const scenario = await run(finalReportLine(partial));
    expect(scenario.report?.load).toEqual(partial);
    const artifact = passingArtifact();
    const result = await measureCandidateArtifact(artifact.artifact.image, {
      run: async () => ({ startedAt: "2026-01-01T00:00:00Z", durationMs: 90_000, ...scenario }),
      base: async () => null,
      buildBase: async () => { throw new Error("unexpected confirmation"); },
    });
    expect(result.verdict).not.toBe("pass");
    expect(result.final).toBeNull();
    expect(result.attempts).toMatchObject([{ load: null }, { load: null }, { load: null }]);
    expect(calls).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test.each(["base", "candidate"] as const)("a fully populated partial %s reading cannot complete a confirmation pair", async member => {
  const artifact = publishedBoardRegression(33_772, 19_103, 3);
  const initial = artifact.final!.report;
  const baseImage = { ...artifact.artifact.image, revisionLabel: artifact.base!.revision };
  const result = await measureCandidateArtifact(artifact.artifact.image, {
    async run(image, confirm) {
      const current = image === baseImage ? "base" : "candidate";
      const report = confirm ? passingReport(current === member ? partial : clean) : initial;
      return { startedAt: initial.checkedAt, durationMs: 90_000, report };
    },
    base: async () => artifact.base,
    buildBase: async () => baseImage,
  });
  expect(result.verdict).not.toBe("pass");
  expect(result.confirmation).toBeNull();
  expect(result.attempts.filter(({ phase }) => phase === `confirmation-${member}`)).toMatchObject([{ load: null }, { load: null }]);
});
