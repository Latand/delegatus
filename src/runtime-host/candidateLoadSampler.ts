import { readFileSync } from "node:fs";

export const CANDIDATE_LOAD_LIMITS = Object.freeze({
  outsideCores: 0.5,
  pairOutsideCoreFloor: 1,
  pairOutsideCoreShare: 0.25,
  stealPercent: 10,
  swapInMiBPerSecond: 1,
  hostMemoryFull: 10,
  containerMemoryFull: 1,
  preflightStart: 30,
  preflightClear: 20,
  preflightQuietMs: 10_000,
});

interface LoadSample {
  at: number;
  host: { total: number; busy: number; steal: number; cpus: number } | null;
  swapPages: number | null;
  containerUsec: number | null;
}

export interface CandidateLoadSummary {
  samples: number;
  durationMs: number;
  hostCpus: number;
  containerCpuSeconds: number | null;
  outsideCores: number | null;
  stealPercent: number | null;
  swapInMiBPerSecond: number | null;
  hostMemoryFullMax: number | null;
  containerMemoryFullMax: number | null;
  preflightTimedOut: boolean;
}

interface LoadPorts {
  read(path: string): string;
  now(): number;
  pageBytes: number;
}

function read(load: Pick<LoadPorts, "read">, path: string): string {
  try { return load.read(path); } catch { return ""; }
}

export function candidateHostCpu(text: string): LoadSample["host"] {
  const fields = /^cpu\s+([^\n]+)/m.exec(text)?.[1]?.trim().split(/\s+/).slice(0, 8).map(Number);
  if (!fields || fields.length !== 8 || fields.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
  const [user, nice, system, idle, io, irq, softirq, steal] = fields as [number, number, number, number, number, number, number, number];
  const busy = user + nice + system + irq + softirq;
  const cpus = [...text.matchAll(/^cpu\d+\s/mg)].length;
  return cpus ? { total: busy + idle + io + steal, busy, steal, cpus } : null;
}

function counter(text: string, field: string): number | null {
  const value = new RegExp(`^${field} (\\d+)$`, "m").exec(text)?.[1];
  return value !== undefined && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function pressureAverage(text: string, kind: "some" | "full"): number | null {
  const value = new RegExp(`^${kind} avg10=(\\d+(?:\\.\\d+)?) `, "m").exec(text)?.[1];
  return value !== undefined && Number(value) <= 100 ? Number(value) : null;
}

function delta(end: number | null | undefined, start: number | null | undefined): number | null {
  return end == null || start == null || end < start ? null : end - start;
}

async function systemPageBytes(): Promise<number> {
  try {
    const child = Bun.spawn(["getconf", "PAGESIZE"], { stdout: "pipe", stderr: "ignore" });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const size = Number(output);
    if (code === 0 && Number.isSafeInteger(size) && size > 0) return size;
  } catch { /* The load files are independently required. */ }
  return 4_096;
}

export async function startCandidateLoadSampler(ports?: LoadPorts): Promise<(mode?: "checkpoint") => CandidateLoadSummary> {
  const source = ports ?? { read: file => readFileSync(file, "utf8"), now: () => performance.now(), pageBytes: await systemPageBytes() };
  let samples = 0;
  let incomplete = false;
  let hostMemoryFullMax: number | null = null;
  let containerMemoryFullMax: number | null = null;
  const sample = (): LoadSample => {
    const host = candidateHostCpu(read(source, "/proc/stat"));
    const swapPages = counter(read(source, "/proc/vmstat"), "pswpin");
    const containerUsec = counter(read(source, "/sys/fs/cgroup/cpu.stat"), "usage_usec");
    if (!host || swapPages === null || containerUsec === null) incomplete = true;
    const hostStall = pressureAverage(read(source, "/proc/pressure/memory"), "full");
    const containerStall = pressureAverage(read(source, "/sys/fs/cgroup/memory.pressure"), "full");
    if (hostStall !== null) hostMemoryFullMax = Math.max(hostMemoryFullMax ?? 0, hostStall);
    if (containerStall !== null) containerMemoryFullMax = Math.max(containerMemoryFullMax ?? 0, containerStall);
    samples++;
    return { at: source.now(), host, swapPages, containerUsec };
  };
  const start = sample();
  const timer = setInterval(sample, 1_000);
  timer.unref();
  return mode => {
    // A checkpoint keeps the sampler running until the final reading.
    if (mode !== "checkpoint") clearInterval(timer);
    const end = sample();
    const durationMs = Math.max(0, end.at - start.at);
    const usec = delta(end.containerUsec, start.containerUsec);
    const total = delta(end.host?.total, start.host?.total);
    const busy = delta(end.host?.busy, start.host?.busy);
    const steal = delta(end.host?.steal, start.host?.steal);
    const pages = delta(end.swapPages, start.swapPages);
    const cpus = end.host?.cpus ?? 0;
    const complete = !incomplete && durationMs > 0 && start.host?.cpus === cpus && total !== null && total > 0;
    const containerCpuSeconds = usec === null ? null : usec / 1_000_000;
    return {
      samples, durationMs, hostCpus: cpus, containerCpuSeconds,
      outsideCores: complete && busy !== null && containerCpuSeconds !== null
        ? Math.max(0, cpus * busy / total - containerCpuSeconds * 1_000 / durationMs) : null,
      stealPercent: complete && steal !== null ? 100 * steal / total : null,
      swapInMiBPerSecond: complete && pages !== null ? (pages * source.pageBytes / 2 ** 20) * 1_000 / durationMs : null,
      hostMemoryFullMax, containerMemoryFullMax, preflightTimedOut: false,
    };
  };
}

export async function awaitCandidateLoadPreflight(
  waitMs: number,
  ports: Pick<LoadPorts, "read" | "now"> = { read: file => readFileSync(file, "utf8"), now: Date.now },
  delay: (ms: number) => Promise<unknown> = Bun.sleep,
): Promise<boolean> {
  const pressure = () => pressureAverage(read(ports, "/proc/pressure/cpu"), "some");
  const limit = CANDIDATE_LOAD_LIMITS;
  const initial = pressure();
  if (initial === null || initial < limit.preflightStart) return true;
  const deadline = ports.now() + waitMs;
  let quietSince: number | null = null;
  while (ports.now() < deadline) {
    await delay(Math.min(1_000, deadline - ports.now()));
    const current = pressure();
    quietSince = current !== null && current < limit.preflightClear ? quietSince ?? ports.now() : null;
    if (quietSince !== null && ports.now() - quietSince >= limit.preflightQuietMs) return true;
  }
  return false;
}

export function candidateLoadSignals(
  load: CandidateLoadSummary | null | undefined,
  mode: "ci" | "local",
  counterpart?: CandidateLoadSummary,
): string[] {
  if (load?.preflightTimedOut) return ["CPU pressure did not clear before measurement"];
  if (!load || load.containerCpuSeconds === null || load.outsideCores === null
    || load.stealPercent === null || load.swapInMiBPerSecond === null) return ["load not measured"];
  const limits = CANDIDATE_LOAD_LIMITS;
  const signals: string[] = [];
  if (mode === "ci" && load.outsideCores >= limits.outsideCores) {
    signals.push(`outside CPU averaged ${load.outsideCores.toFixed(2)} cores`);
  }
  if (mode === "local" && counterpart?.outsideCores != null &&
    Math.abs(load.outsideCores - counterpart.outsideCores) >= Math.max(limits.pairOutsideCoreFloor, load.hostCpus * limits.pairOutsideCoreShare)) {
    signals.push("outside CPU differed between the paired runs");
  }
  if (load.stealPercent >= limits.stealPercent) signals.push(`CPU steal averaged ${load.stealPercent.toFixed(1)}%`);
  if (load.swapInMiBPerSecond >= limits.swapInMiBPerSecond) signals.push(`swap-in averaged ${load.swapInMiBPerSecond.toFixed(2)} MiB/s`);
  if (load.hostMemoryFullMax !== null && load.hostMemoryFullMax >= limits.hostMemoryFull && load.containerMemoryFullMax !== null
    && load.containerMemoryFullMax < limits.containerMemoryFull) {
    signals.push(`outside memory stall reached ${load.hostMemoryFullMax.toFixed(1)}%`);
  }
  return signals;
}
