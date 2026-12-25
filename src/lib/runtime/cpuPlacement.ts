import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { platformLimitDiagnostic } from "./platformLimit";
import { AGENT_SLICE } from "../../../bin/service-priority.mjs";
export { AGENT_SLICE } from "../../../bin/service-priority.mjs";

/*
 * CPU placement for agent hosts and heavy work (docs/design/cpu-placement.md).
 *
 * The serving unit and the agents slice compete as siblings. Their persistent
 * CPU and I/O weights are installed by bin/install-cpu-placement.mjs.
 * Operator hosts keep their scopes in `delegatus-agents.slice` with a high CPU
 * weight. Pipeline and flow hosts, headless runs, gates and workflow setup
 * go to the subordinate `delegatus-agents-work.slice`,
 * each scope with a low weight and its own quota, the slice with an aggregate
 * quota. Release preparation gets an uncapped high-weight scope beside that
 * work slice, with immediate admission. Placement is decided apart from the
 * memory mode: an agent whose memory mode is `watchdog` or `off` still gets its CPU scope.
 *
 * Where the mechanism should exist (Linux outside a container) and cannot be
 * used, work is refused with the reason and the setting that opts out. Operator
 * hosts never wait on it.
 */

export type AgentWorkload = "operator" | "work" | "release";
export const WORK_SLICE = "delegatus-agents-work.slice";
export const OPERATOR_CPU_WEIGHT = 1000;
export const WORK_CPU_WEIGHT = 100;
export const GATE_CPU_WEIGHT = 10;
export const GATE_IO_WEIGHT = 10;
/** Three CPU-equivalents per work scope. */
export const WORK_SCOPE_CPU_QUOTA = 300;
export const CPU_QUOTA_PERIOD_MS = 20;
/** CPUQuotaPeriodSec appeared in systemd 242. */
const MIN_SYSTEMD = 242;

/** Three quarters of the logical CPUs, in whole CPUs, as a systemd percentage. */
export function workAggregateCpuQuota(cpus: number): number {
  return Math.max(100, Math.floor(Math.max(1, cpus) * 0.75) * 100);
}

/**
 * The machine's online CPUs, as `getconf _NPROCESSORS_ONLN` counts them in
 * scripts/gate-slot.sh. The work slice's quota is one machine-wide ceiling that
 * every launch path sets, so it ignores the caller's affinity: a Viewer pinned
 * to six CPUs (AllowedCPUs=0-5) would otherwise lower it to 400% until the next
 * gate raised it again.
 */
export function onlineCpuCount(): number {
  return os.cpus().length || os.availableParallelism();
}

export interface AgentCpuPlan {
  workload: AgentWorkload;
  slice: string;
  weight: number;
  /** Percent of one CPU per scope; null leaves the scope without a ceiling. */
  quotaPercent: number | null;
  periodMs: number;
  systemdVersion: number;
}

export type CpuContainment =
  | { kind: "available"; systemdVersion: number }
  | { kind: "not-applicable"; reason: string }
  | { kind: "missing"; reason: string };

/** Pipeline and flow members are work; every other host serves the operator. */
export function workloadForMemberships(memberships: readonly { kind: string }[] | undefined): AgentWorkload {
  return (memberships ?? []).some((membership) => membership.kind === "pipeline" || membership.kind === "flow") ? "work" : "operator";
}

export class CpuContainmentUnavailable extends Error {
  constructor(reason: string) {
    super(`CPU containment for agent work is unavailable: ${reason}. Set DELEGATUS_AGENT_CPU=off to run work without CPU placement.`);
    this.name = "CpuContainmentUnavailable";
  }
}

export type CpuRunner = (command: string, args: string[]) => string;
// eslint-disable-next-line no-restricted-syntax -- Legacy systemd containment probes and scope setup during serving agent launches.
const run: CpuRunner = (command, args) => execFileSync(command, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
const diagnostics = new Set<string>();
/** Test seam: each line is written once per process, so a test that reads one starts from an empty set. */
export function resetCpuDiagnosticsForTests(): void { diagnostics.clear(); }
function diagnostic(key: string, message: string, platform?: NodeJS.Platform) {
  if (diagnostics.has(key)) return;
  diagnostics.add(key);
  if (platform) platformLimitDiagnostic(`[delegatus] ${message}`, platform);
  else console.warn(`[delegatus] ${message}`);
}

/** Entry points fold `DELEGATUS_X` into `LLV_X` (bin/envAlias.mjs); read both. */
export function delegatusSetting(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  return env[`DELEGATUS_${name}`] ?? env[`LLV_${name}`];
}

function percent(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = /^(\d+)%?$/.exec(value.trim());
  const number = parsed ? Number(parsed[1]) : NaN;
  if (Number.isSafeInteger(number) && number >= 1) return number;
  diagnostic(name, `Invalid ${name}; using ${fallback}%.`);
  return fallback;
}

export interface CpuSettings {
  mode: "auto" | "off";
  scopeQuotaPercent: number;
  aggregateQuotaPercent: number;
}

export function cpuSettings(env: Readonly<Record<string, string | undefined>> = process.env, cpus = onlineCpuCount()): CpuSettings {
  const raw = delegatusSetting(env, "AGENT_CPU") ?? "auto";
  if (raw !== "auto" && raw !== "off") diagnostic("DELEGATUS_AGENT_CPU", "Invalid DELEGATUS_AGENT_CPU; using auto.");
  return {
    mode: raw === "off" ? "off" : "auto",
    scopeQuotaPercent: percent(delegatusSetting(env, "WORK_SCOPE_CPU_QUOTA"), WORK_SCOPE_CPU_QUOTA, "DELEGATUS_WORK_SCOPE_CPU_QUOTA"),
    aggregateQuotaPercent: percent(delegatusSetting(env, "WORK_CPU_QUOTA"), workAggregateCpuQuota(cpus), "DELEGATUS_WORK_CPU_QUOTA"),
  };
}

/**
 * Tasks one agent scope may hold. An agent's own CLI, its MCP servers and its
 * shells run 15–230 tasks (2026-12-19, 34 live scopes); a full pre-push in
 * the scope peaked at 189 and its gate cap is 768 (scripts/gate-tasks.ts).
 * 1,024 keeps that room and stops a fork loop at a thousand processes instead
 * of the user manager's default, which let one scope reach 2,515 spinning
 * children on 2026-12-19.
 */
export const AGENT_SCOPE_TASKS_MAX = 1024;

/** The two runaway bounds every agent scope carries, whatever its placement. */
export interface AgentScopeLimits {
  /** Kernel pids.max for the scope; null leaves the user manager's default. */
  tasksMax: number | null;
  /** CPU ceiling in percent of one CPU for a scope that placement leaves
      without a quota; null leaves it unbounded. */
  cpuQuotaPercent: number | null;
}

/**
 * The runaway bounds for an agent scope. They are independent of placement:
 * `DELEGATUS_AGENT_CPU=off` turns weights, slices and work quotas off, and
 * still leaves one scope unable to take more than the machine's aggregate
 * work budget (three quarters of the CPUs) or more than 1,024 tasks.
 * `DELEGATUS_AGENT_SCOPE_CPU_QUOTA` and `DELEGATUS_AGENT_TASKS_MAX` override
 * each bound; `off` removes it.
 */
export function agentScopeLimits(env: Readonly<Record<string, string | undefined>> = process.env, cpus = onlineCpuCount()): AgentScopeLimits {
  const tasks = delegatusSetting(env, "AGENT_TASKS_MAX");
  const quota = delegatusSetting(env, "AGENT_SCOPE_CPU_QUOTA");
  let tasksMax: number | null = AGENT_SCOPE_TASKS_MAX;
  if (tasks?.trim() === "off") tasksMax = null;
  else if (tasks !== undefined && tasks !== "") {
    const parsed = /^\d+$/.test(tasks.trim()) ? Number(tasks.trim()) : NaN;
    if (Number.isSafeInteger(parsed) && parsed >= 64) tasksMax = parsed;
    else diagnostic("DELEGATUS_AGENT_TASKS_MAX", `Invalid DELEGATUS_AGENT_TASKS_MAX (an integer of at least 64, or off); using ${AGENT_SCOPE_TASKS_MAX}.`);
  }
  const fallback = workAggregateCpuQuota(cpus);
  const cpuQuotaPercent = quota?.trim() === "off" ? null
    : Math.max(100, percent(quota, fallback, "DELEGATUS_AGENT_SCOPE_CPU_QUOTA"));
  return { tasksMax, cpuQuotaPercent };
}

/** `systemd-run -p` arguments for the runaway bounds. A work quota from
    placement is stricter than the ceiling and replaces it. */
export function agentScopeLimitProperties(limits: AgentScopeLimits, placementQuotaPercent: number | null | undefined): string[] {
  return [...(limits.tasksMax === null ? [] : ["-p", `TasksMax=${limits.tasksMax}`]),
    ...(limits.cpuQuotaPercent === null || placementQuotaPercent != null ? [] : ["-p", `CPUQuota=${limits.cpuQuotaPercent}%`])];
}

/** `systemd-run -p` arguments for one scope. */
export function cpuScopeProperties(plan: Pick<AgentCpuPlan, "weight" | "quotaPercent" | "periodMs">): string[] {
  return ["-p", `CPUWeight=${plan.weight}`,
    ...(plan.quotaPercent === null ? [] : ["-p", `CPUQuota=${plan.quotaPercent}%`, "-p", `CPUQuotaPeriodSec=${plan.periodMs}ms`])];
}

/** `systemctl set-property` assignments for the aggregate work slice. */
export function workSliceProperties(aggregateQuotaPercent: number): string[] {
  return [`CPUWeight=${WORK_CPU_WEIGHT}`, `CPUQuota=${aggregateQuotaPercent}%`, `CPUQuotaPeriodSec=${CPU_QUOTA_PERIOD_MS}ms`];
}

/** Keep checks on the agents branch even when per-work quotas are disabled. */
export function gateServiceProperties(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return [`--slice=${env.LLV_OWNED_RUN_CPU_SLICE || AGENT_SLICE}`,
    "-p", `CPUWeight=${GATE_CPU_WEIGHT}`, "-p", `IOWeight=${GATE_IO_WEIGHT}`,
    ...(env.LLV_OWNED_RUN_CPU_SLICE ? ["-p", `CPUQuota=${env.LLV_OWNED_RUN_CPU_QUOTA}%`,
      "-p", `CPUQuotaPeriodSec=${CPU_QUOTA_PERIOD_MS}ms`] : [])];
}

function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split("\n")[0]!.slice(0, 200);
}

/** Prints the kernel's cpu.weight and cpu.max for the scope, then the cpu.max of its slice. */
const CONTROLS_REPORT = 'g=$(sed -n "s/^0:://p" /proc/self/cgroup); for f in "$g/cpu.weight" "$g/cpu.max" "${g%/*}/cpu.max"; do cat "$1$f" 2>/dev/null || echo absent; done';

/**
 * Runs one scope with `plan`'s properties and reads back what the kernel
 * applied. The user manager accepts CPU properties even where an ancestor keeps
 * the cpu controller off (`DisableControllers=cpu`, an undelegated slice), and
 * the scope then runs with no controls, so only the kernel files prove them.
 * Returns why the controls are missing, or null when they hold.
 */
export function verifyCpuScope(plan: Pick<AgentCpuPlan, "slice" | "weight" | "quotaPercent" | "periodMs" | "systemdVersion">, runner: CpuRunner, cgroupRoot = "/sys/fs/cgroup"): string | null {
  let output: string;
  try {
    output = runner("systemd-run", ["--user", "--scope", "--quiet", "--collect", ...(plan.systemdVersion >= 254 ? ["--expand-environment=no"] : []),
      `--slice=${plan.slice}`, ...cpuScopeProperties(plan), "--", "/bin/sh", "-c", CONTROLS_REPORT, "delegatus-cpu-probe", cgroupRoot]);
  } catch (error) { return `the user manager refused a CPU scope in ${plan.slice} (${firstLine(error)})`; }
  const [weight = "absent", max = "absent", sliceMax = "absent"] = output.trim().split("\n").slice(-3).map((line) => line.trim());
  if (weight === "absent") return `the kernel applied no CPU controls to a scope in ${plan.slice}; the cpu controller is off on one of its ancestors`;
  if (weight !== String(plan.weight)) return `the kernel set cpu.weight ${weight} on a scope in ${plan.slice}, not ${plan.weight}`;
  if (plan.quotaPercent !== null && !/^\d+ /.test(max)) return `the kernel applied no CPU quota to a scope in ${plan.slice} (cpu.max ${max})`;
  if (plan.quotaPercent !== null && !/^\d+ /.test(sliceMax)) return `the kernel applied no aggregate CPU quota to ${plan.slice} (cpu.max ${sliceMax})`;
  return null;
}

/** One probe scope proves the kernel applies CPU controls under `slice`. */
export function probeCpuContainment(options: { platform: NodeJS.Platform; cgroupRoot: string; uid: number; runner: CpuRunner; container: boolean; slice: string }): CpuContainment {
  if (options.platform !== "linux") return { kind: "not-applicable", reason: "CPU placement uses Linux cgroups" };
  if (options.container) return { kind: "not-applicable", reason: "inside a container the container runtime owns CPU limits" };
  if (!fs.existsSync(path.join(options.cgroupRoot, "cgroup.controllers"))) return { kind: "missing", reason: "cgroup v2 is not mounted" };
  const manager = path.join(options.cgroupRoot, `user.slice/user-${options.uid}.slice/user@${options.uid}.service/cgroup.controllers`);
  let delegated = "";
  try { delegated = fs.readFileSync(manager, "utf8"); } catch { return { kind: "missing", reason: "the systemd user manager is not running for this user" }; }
  if (!delegated.split(/\s+/).includes("cpu")) return { kind: "missing", reason: "the systemd user manager does not delegate the cpu controller" };
  let version: number;
  try { version = Number(/systemd\s+(\d+)/.exec(options.runner("systemd-run", ["--version"]))?.[1]); }
  catch (error) { return { kind: "missing", reason: `systemd-run is unavailable (${firstLine(error)})` }; }
  if (!(version >= MIN_SYSTEMD)) return { kind: "missing", reason: `systemd ${version || "unknown"} predates CPUQuotaPeriodSec (needs ${MIN_SYSTEMD})` };
  const failure = verifyCpuScope({ slice: options.slice, weight: OPERATOR_CPU_WEIGHT, quotaPercent: null, periodMs: CPU_QUOTA_PERIOD_MS, systemdVersion: version },
    options.runner, options.cgroupRoot);
  return failure ? { kind: "missing", reason: failure } : { kind: "available", systemdVersion: version };
}

export interface CpuPorts {
  /** Stands in for the whole kernel check, the work slice's included. */
  probe?: () => CpuContainment;
  runner?: CpuRunner;
  cpus?: number;
  /** Test seams; production uses the slices above. */
  agentSlice?: string;
  workSlice?: string;
  /** Platform whose limits a not-applicable placement reports; defaults to this process's. */
  platform?: NodeJS.Platform;
}

let cachedContainment: CpuContainment | null = null;
const configuredSlices = new Set<string>();
let testPorts: CpuPorts | null = null;
export function invalidateCpuContainmentProbe(): void { cachedContainment = null; configuredSlices.clear(); }
/** Points every caller that passes no ports at private slices or fakes. */
export function setCpuPortsForTests(ports: CpuPorts | null): void { testPorts = ports; invalidateCpuContainmentProbe(); }

/**
 * The CPU placement for one launch, or null when this install runs without it.
 * Throws CpuContainmentUnavailable for work when the mechanism is expected and
 * missing, including a failed aggregate quota on the work slice and a work
 * scope the kernel gives no quota.
 */
export function planAgentCpu(workload: AgentWorkload, env: Readonly<Record<string, string | undefined>> = process.env, ports: CpuPorts = testPorts ?? {}): AgentCpuPlan | null {
  const settings = cpuSettings(env, ports.cpus);
  if (settings.mode === "off") return null;
  const agentSlice = ports.agentSlice ?? AGENT_SLICE;
  const workSlice = ports.workSlice ?? WORK_SLICE;
  const runner = ports.runner ?? run;
  // A missing mechanism is probed again next time: a user manager that was
  // briefly unreachable must not refuse work until the Viewer restarts.
  const containment = ports.probe ? ports.probe() : cachedContainment ?? probeCpuContainment({ platform: process.platform, cgroupRoot: "/sys/fs/cgroup",
    uid: process.getuid?.() ?? -1, runner, container: fs.existsSync("/.dockerenv") || env.LLV_DOCKER_NSENTER_SHIMS === "1", slice: agentSlice });
  if (!ports.probe && containment.kind !== "missing") cachedContainment = containment;
  if (containment.kind === "not-applicable") { diagnostic("cpu-na", `Agent CPU placement is off: ${containment.reason}.`, ports.platform ?? process.platform); return null; }
  if (containment.kind === "missing") {
    if (workload !== "operator") throw new CpuContainmentUnavailable(containment.reason);
    diagnostic("cpu-missing", `Operator agents run without CPU placement: ${containment.reason}.`);
    return null;
  }
  if (workload !== "work") {
    return { workload, slice: agentSlice, weight: OPERATOR_CPU_WEIGHT, quotaPercent: null, periodMs: CPU_QUOTA_PERIOD_MS, systemdVersion: containment.systemdVersion };
  }
  const plan: AgentCpuPlan = { workload, slice: workSlice, weight: WORK_CPU_WEIGHT, quotaPercent: settings.scopeQuotaPercent, periodMs: CPU_QUOTA_PERIOD_MS, systemdVersion: containment.systemdVersion };
  const key = `${workSlice}:${settings.aggregateQuotaPercent}:${settings.scopeQuotaPercent}`;
  if (!configuredSlices.has(key)) {
    try { runner("systemctl", ["--user", "set-property", "--runtime", workSlice, ...workSliceProperties(settings.aggregateQuotaPercent)]); }
    catch (error) {
      if (!ports.probe) cachedContainment = null;
      throw new CpuContainmentUnavailable(`the work slice quota could not be set (${firstLine(error)})`);
    }
    const failure = ports.probe ? null : verifyCpuScope(plan, runner);
    if (failure) { cachedContainment = null; throw new CpuContainmentUnavailable(failure); }
    configuredSlices.add(key);
  }
  return plan;
}

/**
 * `systemd-run --scope` argv that runs `command` in its own scope under `plan`.
 * The scope executes the command in place, so its PID, process group and
 * inherited descriptors stay the caller's.
 */
export function cpuScopeCommand(plan: AgentCpuPlan, unit: string, description: string, command: string, args: string[]): { command: string; args: string[] } {
  return { command: "systemd-run", args: ["--user", "--scope", "--quiet", "--collect",
    ...(plan.systemdVersion >= 254 ? ["--expand-environment=no"] : []),
    `--unit=${unit}`, `--slice=${plan.slice}`, `--description=${description}`,
    ...cpuScopeProperties(plan), "--", command, ...args] };
}

/** Wraps a first-party heavy command (a publication push and its hooks, a dependency install) in its own work scope. */
export function wrapWorkCommand(command: string, args: string[], options: { label: string; env?: Readonly<Record<string, string | undefined>>; ports?: CpuPorts }): { command: string; args: string[] } {
  const plan = planAgentCpu("work", options.env ?? process.env, options.ports ?? testPorts ?? {});
  if (!plan) return { command, args };
  const label = options.label.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 32);
  return cpuScopeCommand(plan, `delegatus-work-${label}-${randomUUID().slice(0, 12)}.scope`, "Delegatus work", command, args);
}

/** Release install and compilation compete with the aggregate work slice at operator weight.
 * They have immediate admission so a busy test fleet cannot hold a release. */
export function wrapReleaseCommand(command: string, args: string[], label: string, ports: CpuPorts = testPorts ?? {}): { command: string; args: string[]; unit: string | null } {
  const plan = planAgentCpu("release", process.env, ports);
  if (!plan) return { command, args, unit: null };
  const unit = `delegatus-release-${randomUUID().slice(0, 12)}.scope`;
  const wrapped = cpuScopeCommand(plan, unit, `Delegatus ${label}`, command, args);
  wrapped.args.splice(wrapped.args.indexOf("--"), 0, "-p", "KillMode=control-group", "-p", "TimeoutStopSec=2s");
  return { ...wrapped, unit };
}
