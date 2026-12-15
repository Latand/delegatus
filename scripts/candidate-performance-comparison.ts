import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import path from "node:path";
import { candidateHostCpu, CANDIDATE_LOAD_LIMITS } from "../src/runtime-host/candidateLoadSampler";
import {
  CANDIDATE_GATE_TARGET, CANDIDATE_PERFORMANCE_ENTRY, CANDIDATE_PERFORMANCE_IMAGE_BIN,
  parseCandidatePerformanceReport,
} from "../src/runtime-host/candidatePerformance";

const scenarioQuota = { cpus: 4, memoryGiB: 12, network: "none", deadlineSeconds: 600 } as const;
const maxPairedSpread = 0.20;
const dataSources = ["src/lib/agent/registryPerformanceDataset.ts", "src/runtime-host/candidateStateDataset.ts"];
type RunnerFit =
  | { status: "fits"; detail: string; pairedSpread: number; ratios: number[] }
  | { status: "does not fit"; detail: string; pairedSpread?: number; ratios?: number[] }
  | { status: "inconclusive"; detail: string };

type Side = "base" | "head";
type Cost = { runnerCpuSeconds: number; wallSeconds: number };
type Dataset = Omit<NonNullable<ReturnType<typeof parseCandidatePerformanceReport>["measurements"]>["dataset"], "seedMs">;
type Sample = Cost & {
  pair: number;
  side: Side;
  status: "pass" | "deadline" | "refused" | "missing measurement" | "spoiled";
  containerCpuSeconds: number | null;
  outsideCores: number | null;
  stealPercent: number;
  swapInMiBPerSecond: number;
  dataset: Dataset | null;
  scenarioVersion: number | null;
};

export async function compareScenarioPairs(measure: (pair: number, side: Side) => Promise<void>) {
  for (const pair of [1, 2, 3]) {
    const sides: Side[] = pair === 2 ? ["head", "base"] : ["base", "head"];
    for (const side of sides) await measure(pair, side);
  }
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[1]!;
}

export function runnerFit(samples: readonly Sample[], vcpus: number, memoryGiB: number): RunnerFit {
  if (vcpus !== scenarioQuota.cpus || memoryGiB < scenarioQuota.memoryGiB) {
    return { status: "inconclusive", detail: "Runner resources differ from the reference quota." } as const;
  }
  if (samples.length !== 6 || samples.some(sample => sample.status === "spoiled")) {
    return { status: "inconclusive", detail: "Three complete, unspoiled pairs are required." } as const;
  }
  if (samples.some(sample => sample.status === "deadline")) {
    return { status: "does not fit", detail: "A scenario exceeded the 10-minute budget in this run." } as const;
  }
  if (samples.some(sample => sample.status !== "pass")) {
    return { status: "inconclusive", detail: "At least one scenario refused or lacked measurements." } as const;
  }
  const dataset = JSON.stringify(samples[0]!.dataset);
  const versions = new Set(samples.flatMap(sample => sample.scenarioVersion ?? []));
  if (!samples[0]!.dataset || samples.some(sample => JSON.stringify(sample.dataset) !== dataset) || versions.size > 1) {
    return { status: "inconclusive", detail: "The scenario versions or recorded census datasets differ." } as const;
  }
  const ratios = [1, 2, 3].map(pair => {
    const base = samples.find(sample => sample.pair === pair && sample.side === "base")!;
    const head = samples.find(sample => sample.pair === pair && sample.side === "head")!;
    return head.wallSeconds / base.wallSeconds;
  });
  const pairedSpread = (Math.max(...ratios) - Math.min(...ratios)) / median(ratios);
  return pairedSpread > maxPairedSpread
    ? { status: "does not fit", detail: "Paired wall-time ratio spread exceeded 20% of its median.", pairedSpread, ratios } as const
    : { status: "fits", detail: "All three pairs completed on matching data within the calibration spread.", pairedSpread, ratios } as const;
}
async function command(args: string[], options: { seconds?: number; live?: boolean; quiet?: boolean } = {}) {
  const child = Bun.spawn(args, {
    stdout: options.live ? "inherit" : "pipe", stderr: options.quiet ? "ignore" : "inherit",
  });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, (options.seconds ?? 30) * 1000);
  try {
    const [code, stdout] = await Promise.all([child.exited, child.stdout instanceof ReadableStream
      ? new Response(child.stdout).text() : ""]);
    return { code, stdout, timedOut };
  } finally {
    clearTimeout(deadline);
  }
}

async function checked(args: string[], options?: Parameters<typeof command>[1]): Promise<string> {
  const { code, stdout, timedOut } = await command(args, options);
  if (timedOut) throw new Error(`${args[0]} ${args[1]} reached its deadline`);
  if (code !== 0) throw new Error(`${args[0]} ${args[1]} exited ${code}`);
  return stdout.trim();
}

async function resolveRef(ref: string | undefined, side: Side) {
  if (!ref) throw new Error(`Missing ${side} ref`);
  for (const name of [ref, `refs/remotes/origin/${ref.replace(/^refs\/heads\//, "")}`]) {
    const { code, stdout } = await command(["git", "rev-parse", "--verify", "--end-of-options", `${name}^{commit}`], { quiet: true });
    const sha = stdout.trim();
    if (code === 0 && /^[a-f0-9]{40}$/.test(sha)) return sha;
  }
  throw new Error(`The ${side} ref did not resolve to a fetched commit. Supply a full SHA, branch or tag.`);
}

function readHostCounters() {
  const cpu = candidateHostCpu(readFileSync("/proc/stat", "utf8"));
  const swapPages = /^pswpin (\d+)$/m.exec(readFileSync("/proc/vmstat", "utf8"))?.[1];
  if (!cpu || swapPages === undefined) throw new Error("Runner CPU or swap accounting is missing");
  return { ...cpu, swapPages: Number(swapPages) };
}

async function time<T>(ticks: number, pageBytes: number, run: () => Promise<T>) {
  const start = readHostCounters();
  const startedAt = performance.now();
  const result = await run();
  const wallSeconds = (performance.now() - startedAt) / 1000;
  const end = readHostCounters();
  if (wallSeconds <= 0 || end.total <= start.total || end.busy < start.busy
    || end.steal < start.steal || end.swapPages < start.swapPages) throw new Error("Runner counters did not advance consistently");
  return {
    result, wallSeconds, runnerCpuSeconds: (end.busy - start.busy) / ticks,
    stealPercent: 100 * (end.steal - start.steal) / (end.total - start.total),
    swapInMiBPerSecond: (end.swapPages - start.swapPages) * pageBytes / 2 ** 20 / wallSeconds,
  };
}

async function build(side: Side, sha: string, scratch: string, ticks: number, pageBytes: number) {
  const context = mkdtempSync(path.join(scratch, "context-"));
  const archive = path.join(context, "source.tar");
  const builder = `candidate-comparison-${randomUUID()}`;
  const tag = `candidate-comparison:${side}`;
  try {
    await checked(["git", "archive", "--output", archive, "--format=tar", sha], { seconds: 120 });
    await checked(["tar", "-xf", archive, "-C", context], { seconds: 120 });
    rmSync(archive);
    await checked(["docker", "buildx", "create", "--driver", "docker-container", "--name", builder]);
    const { wallSeconds, runnerCpuSeconds } = await time(ticks, pageBytes, () => checked([
      "docker", "buildx", "build", "--builder", builder, "--load", "--target", CANDIDATE_GATE_TARGET, "-t", tag, context,
    ], { seconds: 1500, live: true })).finally(() => checked(["docker", "buildx", "rm", builder], { seconds: 60 }));
    const id = await checked(["docker", "image", "inspect", "--format", "{{.Id}}", tag]);
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Built gate image has no usable digest");
    return { sha, id, wallSeconds, runnerCpuSeconds };
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

const containerScript = `
  set -eu
  cpu() { awk '$1 == "usage_usec" {print $2}' /sys/fs/cgroup/cpu.stat; }
  printf 'comparison-cpu-start %s\\n' "$(cpu)"
  status=0
  "$LLV_CANDIDATE_PERFORMANCE_BIN" run "$1" || status=$?
  printf '\\ncomparison-cpu-end %s\\n' "$(cpu)"
  exit "$status"
`;

async function sample(pair: number, side: Side, image: string, ticks: number, pageBytes: number): Promise<Sample> {
  const name = `candidate-comparison-${randomUUID()}`;
  const { result, wallSeconds, runnerCpuSeconds, stealPercent, swapInMiBPerSecond } = await time(ticks, pageBytes, async () => {
    const run = await command([
      "docker", "run", "--rm", "--init", "--name", name, "--network", scenarioQuota.network,
      "--cpus", String(scenarioQuota.cpus), "--memory", `${scenarioQuota.memoryGiB}g`,
      "--memory-swap", `${scenarioQuota.memoryGiB}g`, "-e", `LLV_CANDIDATE_PERFORMANCE_BIN=${CANDIDATE_PERFORMANCE_IMAGE_BIN}`,
      "--entrypoint", "sh", image, "-c", containerScript, "candidate-comparison", CANDIDATE_PERFORMANCE_ENTRY,
    ], { seconds: scenarioQuota.deadlineSeconds });
    if (!run.timedOut) return run;
    await command(["docker", "container", "rm", "--force", name], { quiet: true });
    const remaining = await checked(["docker", "container", "ls", "-aq", "--filter", `name=^/${name}$`]);
    if (remaining) throw new Error("The timed-out comparison container did not stop");
    return run;
  });
  const deadline = result.timedOut;
  const start = /^comparison-cpu-start (\d+)$/m.exec(result.stdout)?.[1];
  const end = /^comparison-cpu-end (\d+)$/m.exec(result.stdout)?.[1];
  const usec = Number(end) - Number(start);
  const containerCpuSeconds = usec > 0 ? usec / 1_000_000 : null;
  const outsideCores = containerCpuSeconds === null ? null : Math.max(0, (runnerCpuSeconds - containerCpuSeconds) / wallSeconds);
  let dataset: Dataset | null = null;
  let scenarioVersion: number | null = null;
  let status: Sample["status"] = deadline ? "deadline" : "missing measurement";
  if (!deadline) {
    try {
      const report = parseCandidatePerformanceReport(result.stdout);
      if (report.measurements) {
        const { seedMs: _seedMs, ...census } = report.measurements.dataset;
        dataset = census;
      }
      scenarioVersion = report.scenario?.version ?? null;
      if (!report.ok || result.code !== 0) status = "refused";
      else if (dataset && containerCpuSeconds !== null) status = "pass";
    } catch { /* Retain counters and the missing measurement verdict. */ }
  }
  const limits = CANDIDATE_LOAD_LIMITS;
  if ((status === "pass" || status === "deadline") && ((outsideCores ?? 0) >= limits.outsideCores
    || stealPercent >= limits.stealPercent || swapInMiBPerSecond >= limits.swapInMiBPerSecond)) status = "spoiled";
  return { pair, side, status, wallSeconds, runnerCpuSeconds, containerCpuSeconds, outsideCores, stealPercent,
    swapInMiBPerSecond, dataset, scenarioVersion };
}

async function main() {
  const { RUNNER_TEMP, RUNNER_ENVIRONMENT, GITHUB_ACTIONS, GITHUB_STEP_SUMMARY } = process.env;
  if (RUNNER_ENVIRONMENT !== "github-hosted" || GITHUB_ACTIONS !== "true" || !RUNNER_TEMP || !GITHUB_STEP_SUMMARY) {
    throw new Error("The comparison requires a GitHub-hosted Actions runner");
  }
  const output = path.join(RUNNER_TEMP, "candidate-performance-comparison");
  mkdirSync(output, { recursive: true });
  const vcpus = availableParallelism();
  const memoryGiB = totalmem() / 2 ** 30;
  const builds: Partial<Record<Side, Awaited<ReturnType<typeof build>>>> = {};
  const samples: Sample[] = [];
  const summary = [
    "## Candidate performance CPU-seconds per release",
    "",
    `This runner has ${vcpus} vCPU and ${memoryGiB.toFixed(2)} GiB RAM. The scenario runs with 4 CPUs, 12 GiB and networking disabled.`,
    "",
    "Release figures cover one cold gate-image build and one synthetic scenario. The base cost recurs per install attempt and the head cost occurs per artifact. Local checks and CI retries have separate costs.",
    "",
  ];
  let fit: RunnerFit = { status: "inconclusive", detail: "Comparison did not complete." };
  const releaseCpuSeconds: Partial<Record<Side, { median: number; min: number; max: number }>> = {};
  try {
    const base = await resolveRef(process.env.COMPARISON_BASE_REF, "base");
    const head = await resolveRef(process.env.COMPARISON_HEAD_REF, "head");
    const sources = await Promise.all([base, head].map(sha => checked(["git", "ls-tree", sha, "--", ...dataSources])));
    if (sources[0]?.split("\n").length !== dataSources.length || sources[0] !== sources[1]) {
      throw new Error("The two refs must use the same synthetic data generators");
    }
    const ticks = Number(await checked(["getconf", "CLK_TCK"]));
    const pageBytes = Number(await checked(["getconf", "PAGESIZE"]));
    if (!Number.isSafeInteger(ticks) || ticks <= 0 || !Number.isSafeInteger(pageBytes) || pageBytes <= 0) {
      throw new Error("Runner counter units are unavailable");
    }
    builds.base = await build("base", base, RUNNER_TEMP, ticks, pageBytes);
    builds.head = await build("head", head, RUNNER_TEMP, ticks, pageBytes);
    await compareScenarioPairs(async (pair, side) => {
      samples.push(await sample(pair, side, builds[side]!.id, ticks, pageBytes));
    });
    fit = runnerFit(samples, vcpus, memoryGiB);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unexpected comparison failure";
    console.error(detail);
    fit = { status: "inconclusive", detail: "The comparison stopped early. See the job log for the failing step." };
  } finally {
    summary.push("| Release | Commit | Build CPU s | Build wall s |", "| --- | --- | ---: | ---: |");
    for (const side of ["base", "head"] as const) {
      const image = builds[side];
      if (image) summary.push(`| ${side} | \`${image.sha}\` | ${image.runnerCpuSeconds.toFixed(2)} | ${image.wallSeconds.toFixed(2)} |`);
    }
    summary.push("", "| Pair | Release | Status | Scenario runner CPU s | Scenario container CPU s | Scenario wall s |",
      "| ---: | --- | --- | ---: | ---: | ---: |");
    for (const row of samples) summary.push(`| ${row.pair} | ${row.side} | ${row.status} | ${row.runnerCpuSeconds.toFixed(2)} | ${row.containerCpuSeconds?.toFixed(2) ?? "—"} | ${row.wallSeconds.toFixed(2)} |`);
    if ("ratios" in fit && typeof fit.pairedSpread === "number") {
      summary.push("", "| Release | CPU s per release, median | Range |", "| --- | ---: | ---: |");
      for (const side of ["base", "head"] as const) {
        const totals = samples.filter(row => row.side === side).map(row => row.runnerCpuSeconds + builds[side]!.runnerCpuSeconds);
        const numbers = { median: median(totals), min: Math.min(...totals), max: Math.max(...totals) };
        releaseCpuSeconds[side] = numbers;
        summary.push(`| ${side} | ${numbers.median.toFixed(2)} | ${numbers.min.toFixed(2)}–${numbers.max.toFixed(2)} |`);
      }
    }
    summary.push("", `**4-vCPU runner: ${fit.status}.** ${fit.detail}`);
    if ("ratios" in fit && typeof fit.pairedSpread === "number") summary.push("", `Paired wall-time ratio spread: ${(100 * fit.pairedSpread).toFixed(1)}%.`);
    const markdown = summary.join("\n") + "\n";
    writeFileSync(path.join(output, "summary.md"), markdown);
    writeFileSync(path.join(output, "comparison.json"), JSON.stringify({
      vcpus, memoryGiB, scenarioQuota, builds, samples, releaseCpuSeconds, fit,
    }, null, 2) + "\n");
    appendFileSync(GITHUB_STEP_SUMMARY, markdown);
  }
  if (fit.status !== "fits") process.exitCode = 1;
}

if (import.meta.main) await main();
