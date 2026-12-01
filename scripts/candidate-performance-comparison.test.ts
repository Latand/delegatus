import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compareScenarioPairs, runnerFit } from "./candidate-performance-comparison";

type Sample = Parameters<typeof runnerFit>[0][number];

function captures(): Sample[] {
  const dataset = {
    scale: 1, rows: 53_299, coldRows: 52_000, payloadBytes: 20_000_000, transcripts: 80,
    receipts: { total: 100, failedStructured: 20, failedLegacy: 10, conflicted: 5 },
  };
  return [1, 2, 3].flatMap(pair => (["base", "head"] as const).map(side => ({
    pair, side, status: "pass", wallSeconds: side === "base" ? 100 : 110,
    runnerCpuSeconds: 150, containerCpuSeconds: 149, outsideCores: 0.01, stealPercent: 0,
    swapInMiBPerSecond: 0, dataset, scenarioVersion: side === "base" ? null : 1,
  })));
}

test("only an explicit dispatch can start a read-only hosted comparison", () => {
  const workflow = Bun.YAML.parse(readFileSync(
    new URL("../.github/workflows/candidate-performance-comparison.yml", import.meta.url), "utf8",
  )) as { on: { workflow_dispatch: { inputs: Record<string, unknown> } } };
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(workflow.on.workflow_dispatch.inputs).toEqual({
    base_ref: { description: expect.any(String), required: true, type: "string" },
    head_ref: { description: expect.any(String), required: true, type: "string" },
  });
  expect(workflow).toMatchObject({
    permissions: { contents: "read" },
    jobs: { compare: { "runs-on": "ubuntu-24.04" } },
  });
});

test("pairs alternate on one runner and each waits for the previous scenario", async () => {
  const events: string[] = [];
  await compareScenarioPairs(async (pair, side) => {
    events.push(`start ${pair} ${side}`);
    await Promise.resolve();
    events.push(`finish ${pair} ${side}`);
  });
  expect(events).toEqual(["1 base", "1 head", "2 head", "2 base", "3 base", "3 head"]
    .flatMap(run => [`start ${run}`, `finish ${run}`]));
});

test("a complete and repeatable calibration fits the reference runner", () => {
  expect(runnerFit(captures(), 4, 15)).toMatchObject({ status: "fits", pairedSpread: 0 });
  expect(runnerFit(captures(), 2, 15).status).toBe("inconclusive");
  expect(runnerFit(captures(), 4, 8).status).toBe("inconclusive");
});

test("a deadline or large spread shows the reference runner did not fit", () => {
  const samples = captures();
  samples[1]!.wallSeconds = 150;
  expect(runnerFit(samples, 4, 15)).toMatchObject({ status: "does not fit", pairedSpread: expect.any(Number) });
  samples[1]!.status = "deadline";
  expect(runnerFit(samples, 4, 15)).toMatchObject({ status: "does not fit", detail: expect.stringContaining("10-minute") });
});

test("partial, spoiled, refused or mismatched samples give no fit verdict", () => {
  const samples = captures();
  expect(runnerFit(samples.slice(0, -1), 4, 15).status).toBe("inconclusive");
  for (const status of ["spoiled", "refused", "missing measurement"] as const) {
    samples[1]!.status = status;
    expect(runnerFit(samples, 4, 15).status).toBe("inconclusive");
  }
  samples[1]!.status = "pass";
  samples[1]!.dataset = { ...samples[1]!.dataset!, rows: 52_000 };
  expect(runnerFit(samples, 4, 15)).toMatchObject({ status: "inconclusive", detail: expect.stringContaining("datasets differ") });
});
