import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import { cpuPressurePolicy, CpuPressureGate, parseCpuPressure, type CpuPressurePolicy } from "./cpuPressure";
import { onlineCpuCount } from "./cpuPlacement";

export const GATE_LOAD_PER_CPU_LIMIT = 0.85;
export const GATE_LOAD_WAIT_MS = 10 * 60_000;

export function gateLoadTarget(env: Readonly<Partial<NodeJS.ProcessEnv>>): number {
  const raw = env.LLV_GATE_LOAD_TARGET;
  const target = raw === undefined ? GATE_LOAD_PER_CPU_LIMIT : Number(raw);
  if (!Number.isFinite(target) || target <= 0 || target > 1) {
    throw new Error("LLV_GATE_LOAD_TARGET must be a fraction greater than 0 and at most 1");
  }
  return target;
}

function readLoadPerCpu(env: Readonly<Partial<NodeJS.ProcessEnv>>): number {
  const load = env.LLV_GATE_LOADAVG_FILE
    ? Number(/^(\d+(?:\.\d+)?)(?:\s|$)/.exec(readFileSync(env.LLV_GATE_LOADAVG_FILE, "utf8"))?.[1])
    : os.loadavg()[0]!;
  return load / onlineCpuCount();
}

export class GateCpuPressure {
  private readonly pressure: CpuPressureGate | null;
  private sample: number | null = null;
  private readonly target: number;
  private readonly psiFile: string;

  constructor(private readonly policy: CpuPressurePolicy | null, private readonly env: Readonly<Partial<NodeJS.ProcessEnv>> = process.env,
    private readonly ports?: { now: () => number; pressure: () => number | null; loadPerCpu: () => number }) {
    this.target = gateLoadTarget(env);
    this.psiFile = env.LLV_GATE_PSI_FILE ?? "/proc/pressure/cpu";
    this.pressure = policy ? new CpuPressureGate(policy, { now: ports?.now ?? (() => performance.now()), sample: () => this.sample }) : null;
  }

  /** Queue readiness can sample PSI without holding a lock. */
  async check(): Promise<string | null> {
    if (!this.policy || this.ports) return this.checkNow();
    let psi = null;
    try { psi = parseCpuPressure(await fs.readFile(this.psiFile, "utf8")); } catch { /* Load average still applies. */ }
    return this.evaluate(psi);
  }

  /** A fresh sample in the grant transaction, with no await before the grant. */
  checkNow(): string | null {
    let psi = null;
    if (this.policy) {
      try { psi = this.ports ? this.ports.pressure() : parseCpuPressure(readFileSync(this.psiFile, "utf8")); }
      catch { /* Load average still applies. */ }
    }
    return this.evaluate(psi);
  }

  private evaluate(psi: number | null): string | null {
    this.sample = psi;
    const hold = this.pressure?.check();
    let load: number;
    try { load = this.ports ? this.ports.loadPerCpu() : readLoadPerCpu(this.env); } catch { load = NaN; }
    if (!Number.isFinite(load) || load < 0) return "Waiting for load: missing 1-minute load average";
    if (load >= this.target) return `Waiting for load below ${this.target} per CPU (1-minute load: ${load.toFixed(2)} per CPU)`;
    return hold && this.policy
      ? `Waiting for measured CPU pressure to stay below ${this.policy.releaseBelow}% for ${this.policy.releaseAfterMs / 1000} s (waiting for load)`
      : null;
  }
}

export function gateCpuPressure(env: Readonly<Partial<NodeJS.ProcessEnv>>): GateCpuPressure {
  const policy = cpuPressurePolicy(env);
  return new GateCpuPressure(policy ? { ...policy, releaseAfterMs: Number(env.LLV_GATE_PSI_RELEASE_SECONDS ?? 10) * 1000 } : null, env);
}
