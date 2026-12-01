#!/usr/bin/env node
/*
 * Writes the systemd user-manager files that give production CPU priority over
 * agent work (docs/design/cpu-placement.md). The checkout deploy and launcher
 * use the same writer. Activation can reload the manager without restarting
 * any unit. Moving an already running service takes a separate stop/start.
 *
 *   node bin/install-cpu-placement.mjs [--unit delegatus.service] [--dir DIR] [--memory-high VALUE] [--force] [--apply]
 *
 * With --memory-high VALUE it also writes the service's memory ceiling:
 * MemoryHigh, the soft limit. Above it the kernel reclaims the service's page
 * cache and slows the allocations of every process in the service cgroup; it
 * kills nothing. That cgroup also holds the pipe relays and guardians of
 * running agents, so the ceiling is written only when asked for, and a hard
 * MemoryMax is never written. VALUE is a systemd memory value of at least
 * 1 GiB (48G, 40%) or infinity. Try a value on the running service first:
 * docs/agent-resource-limits.md.
 *
 * DIR defaults to ${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user. An existing
 * file with other content is left alone unless --force is given.
 */
import fs from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_SLICE, AGENT_WEIGHT, SERVICE_SLICE, VIEWER_WEIGHT, readCgroupWeights, weightsMatch, userServiceCgroup } from "./service-priority.mjs";
import { SERVICE_UNIT, unitRunsLauncher } from "./launcher-service-proof.mjs";
import { managerConfigHome, SERVICE_NAME, serviceCommand } from "./service-manager.mjs";

const serviceDropIn = (weight = VIEWER_WEIGHT) =>
  `[Service]\nSlice=${SERVICE_SLICE}\nCPUAccounting=yes\nCPUWeight=${weight}\n`;
const agentsDropIn = (weight = AGENT_WEIGHT) => `[Slice]\nCPUAccounting=yes\nCPUWeight=${weight}\n`;
const ioWeight = (weight) => `IOAccounting=yes\nIOWeight=${weight}\n`;

/** Matches workAggregateCpuQuota in src/lib/runtime/cpuPlacement.ts. */
export function workAggregateCpuQuota(cpus) {
  return Math.max(100, Math.floor(Math.max(1, cpus) * 0.75) * 100);
}

/** Matches onlineCpuCount: the machine's online CPUs, whatever this process's affinity. */
export function onlineCpuCount() {
  return os.cpus().length || os.availableParallelism();
}

const MEMORY_UNITS = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
/** Below this the service cannot hold even an idle Viewer and its workers. */
export const MINIMUM_MEMORY_HIGH_BYTES = 1024 ** 3;

/** A soft ceiling the service can run under: `infinity`, or at least 1 GiB
    given as bytes with an optional K/M/G/T suffix or as 1% to 100% of memory. */
export function validMemoryHigh(value, totalBytes = os.totalmem()) {
  if (value === "infinity") return true;
  const match = /^(\d+(?:\.\d+)?)(%|[KMGT]?)$/.exec(value ?? "");
  if (!match) return false;
  const amount = Number(match[1]);
  if (match[2] === "%") return amount >= 1 && amount <= 100 && totalBytes * amount / 100 >= MINIMUM_MEMORY_HIGH_BYTES;
  return Number.isInteger(amount) && amount * MEMORY_UNITS[match[2]] >= MINIMUM_MEMORY_HIGH_BYTES;
}

/** `memoryHigh` adds the service's soft memory ceiling; without it no file
    here names a memory property. The operator chose that value in this run,
    so its file replaces an earlier one without --force. */
export function cpuPlacementFiles({ unit = "delegatus.service", cpus = onlineCpuCount(), memoryHigh, totalBytes } = {}) {
  if (memoryHigh !== undefined && !validMemoryHigh(memoryHigh, totalBytes)) throw new Error(`not a usable MemoryHigh value: ${memoryHigh}`);
  return [
    ...(memoryHigh === undefined ? [] : [{ path: `${unit}.d/memory.conf`, text: `[Service]\nMemoryAccounting=yes\nMemoryHigh=${memoryHigh}\n`, chosen: true }]),
    { path: `${unit}.d/cpu.conf`, text: serviceDropIn() + ioWeight(VIEWER_WEIGHT), legacy: serviceDropIn() },
    { path: `${AGENT_SLICE}.d/cpu.conf`, text: agentsDropIn() + ioWeight(AGENT_WEIGHT), legacy: agentsDropIn(100) },
    { path: "delegatus-agents-work.slice", text: `[Unit]\nDescription=Delegatus test and pipeline workloads\n\n[Slice]\nCPUAccounting=yes\nCPUWeight=100\nCPUQuota=${workAggregateCpuQuota(cpus)}%\nCPUQuotaPeriodSec=20ms\n` },
    { path: AGENT_SLICE, text: "[Unit]\nDescription=Delegatus agents\n\n[Slice]\n" },
  ];
}

export function activationSteps(unit = "delegatus.service", memoryHigh = undefined) {
  return [
    "systemctl --user daemon-reload",
    "# Moving the service into delegatus.slice takes a stop and a start at a quiet moment, after hosted agents finish.",
    "# A restart is not enough: while a process the stop spared stays in the old cgroup, systemd starts the service there again.",
    "# A checkout installation runs scripts/deploy-checkout.py (docs/deploy-checkout.md). By hand, cleanup starts on exit, including stop/wait errors and HUP/INT/TERM:",
    `( trap 'status=$?; trap - EXIT HUP INT TERM; systemctl --user start "${unit}" || exit $?; exit "$status"' EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM; systemctl --user stop '${unit}' || exit $?; for _ in $(seq 60); do group=$(systemctl --user show '${unit}' -p ControlGroup --value) || exit $?; [ -z "$group" ] && break; sleep 1 || exit $?; done )`,
    `# ControlGroup must end in delegatus.slice/${unit}; an unchanged path names a process that outlived the stop.`,
    `systemctl --user show -p Slice -p ControlGroup -p CPUWeight -p IOWeight '${unit}' ${AGENT_SLICE}`,
    "systemctl --user show delegatus-agents-work.slice -p CPUWeight -p CPUQuotaPerSecUSec -p CPUQuotaPeriodUSec",
    ...(memoryHigh === undefined ? [] : [
      "# The memory ceiling is soft: MemoryHigh shows the chosen value and MemoryMax stays infinity.",
      `systemctl --user show '${unit}' -p MemoryHigh -p MemoryMax -p MemoryCurrent`,
    ]),
  ];
}

export function installCpuPlacement({ dir, unit = "delegatus.service", cpus, memoryHigh = undefined, force = false }) {
  const results = [];
  for (const file of cpuPlacementFiles({ unit, cpus, memoryHigh })) {
    const target = path.join(dir, file.path);
    let existing = null;
    try { existing = fs.readFileSync(target, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (existing === file.text) { results.push({ path: target, outcome: "unchanged" }); continue; }
    if (existing !== null && existing !== file.legacy && !force && !file.chosen) { results.push({ path: target, outcome: "kept" }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, file.text, { mode: 0o644, flag: "wx" });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    results.push({ path: target, outcome: existing === null ? "written" : "replaced" });
  }
  return results;
}

/** @param {string[]} args */
async function systemctl(args) {
  const result = await serviceCommand("systemctl", ["--user", ...args]);
  if (result.code !== 0) throw new Error("systemd user manager refused the priority check");
  return result.stdout;
}

/** @param {{unit: string, dir: string, run?: typeof systemctl}} options */
export async function applyCpuPlacement({ unit, dir, run = systemctl, forceReload = false }) {
  const results = installCpuPlacement({ unit, dir });
  if (results.slice(0, 2).some(result => result.outcome === "kept")) {
    const files = results.slice(0, 2).filter(result => result.outcome === "kept").map(result => result.path).join(", ");
    throw new Error(`retained CPU priority drop-in conflicts with required weights: ${files}`);
  }
  const show = (name) => run(["show", name, "-p", "NeedDaemonReload", "-p", "DropInPaths", "-p", "Slice", "-p", "CPUWeight", "-p", "IOWeight"]);
  const read = async () => Promise.all([show(unit), show(AGENT_SLICE)]);
  let loaded = await read().catch(() => ["", ""]);
  const targetMatches = (output, weight) => output.split("\n").includes(`CPUWeight=${weight}`) && output.split("\n").includes(`IOWeight=${weight}`);
  const configured = () => loaded[0].split("\n").includes(`Slice=${SERVICE_SLICE}`)
    && targetMatches(loaded[0], VIEWER_WEIGHT) && targetMatches(loaded[1], AGENT_WEIGHT);
  const loadedDropIns = () => loaded.every((output, index) => {
    const names = /^DropInPaths=(.*)$/m.exec(output)?.[1];
    const file = results[index].path;
    const escaped = file.replaceAll("\\", "\\\\").replaceAll(" ", "\\x20");
    return names !== undefined && [file, file.replaceAll(" ", "\\x20"), escaped].some(spelling => ` ${names} `.includes(` ${spelling} `));
  });
  if (forceReload || results.some(result => result.outcome === "written" || result.outcome === "replaced")
      || !loadedDropIns() || loaded.some(output => output.includes("NeedDaemonReload=yes"))) {
    await run(["daemon-reload"]);
    loaded = await read();
  }
  if (!configured()) throw new Error("systemd did not load the required Delegatus CPU and I/O weights");
  if (!loadedDropIns()) throw new Error("systemd did not report both loaded Delegatus priority drop-ins");
}

/** Update only the service that owns the running launcher. */
export async function refreshLauncherCpuPlacement(installRoot) {
  const testFixture = process.env.NODE_ENV === "test";
  const membershipsPath = testFixture ? process.env.LLV_TEST_CPU_PLACEMENT_MEMBERSHIPS : undefined;
  if (process.platform !== "linux" || !process.env.INVOCATION_ID && !membershipsPath) return;
  const cgroupRoot = testFixture ? process.env.LLV_TEST_CPU_PLACEMENT_CGROUP_ROOT || "/sys/fs/cgroup" : "/sys/fs/cgroup";
  const groups = userServiceCgroup(await readFile(membershipsPath || "/proc/self/cgroup", "utf8"));
  if (!groups) return;
  if (groups.unit !== SERVICE_NAME) {
    // A terminal or transient agent service can also launch the CLI. Only
    // install drop-ins for a persistent service that actually owns it.
    const shown = await systemctl(["show", groups.unit, "-p", "Transient", "-p", "ExecStart", "-p", "WorkingDirectory", "-p", "MainPID"]).catch(error => {
      // System can still read this process's cgroup while the manager is offline.
      process.env.LLV_PRIORITY_SERVICE_UNIT = groups.unit;
      throw error;
    });
    if (!shown.split("\n").includes("Transient=no")) return;
    if (!unitRunsLauncher(groups.unit, installRoot, process.pid, { show: () => shown })) return;
  }
  process.env.LLV_PRIORITY_SERVICE_UNIT = groups.unit;
  await applyCpuPlacement({ unit: groups.unit, dir: await managerUnitDirectory() });
  const agentDirectory = path.join(cgroupRoot, groups.agents);
  const [viewer, agents, activeAgents] = await Promise.all([
    readCgroupWeights(path.join(cgroupRoot, groups.viewer)),
    readCgroupWeights(agentDirectory),
    stat(agentDirectory).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    }),
  ]);
  if (!groups.siblings || !weightsMatch(viewer, VIEWER_WEIGHT)
      || (activeAgents && !weightsMatch(agents, AGENT_WEIGHT))) {
    throw new Error("the kernel has not applied the required service priority");
  }
}

async function managerUnitDirectory() {
  const manager = await systemctl(["show-environment"]);
  const config = managerConfigHome(manager, path.join(os.userInfo().homedir, ".config"));
  if (!path.isAbsolute(config)) throw new Error("systemd configuration directory is not absolute");
  return path.join(config, "systemd", "user");
}

async function main(argv) {
  const option = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined; };
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write("usage: install-cpu-placement.mjs [--unit delegatus.service] [--dir DIR] [--memory-high VALUE] [--force] [--apply]\n");
    return 0;
  }
  if (process.platform !== "linux") { process.stderr.write("CPU placement files are for a Linux systemd user manager.\n"); return 2; }
  const unit = option("--unit") ?? "delegatus.service";
  if (!SERVICE_UNIT.test(unit)) { process.stderr.write(`not a service unit name: ${unit}\n`); return 2; }
  const apply = argv.includes("--apply");
  if (apply) {
    if (argv.includes("--force") || argv.includes("--memory-high")) return 2;
    await applyCpuPlacement({ unit, dir: option("--dir") ?? await managerUnitDirectory() });
    return 0;
  }
  const dir = option("--dir") ?? path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user");
  const memoryHigh = argv.includes("--memory-high") ? option("--memory-high") ?? "" : undefined;
  if (memoryHigh !== undefined && !validMemoryHigh(memoryHigh)) { process.stderr.write(`not a usable MemoryHigh value (infinity, or at least 1G as bytes, K/M/G/T or 1%..100%): ${memoryHigh}\n`); return 2; }
  const results = installCpuPlacement({ dir, unit, memoryHigh, force: argv.includes("--force") });
  for (const result of results) process.stdout.write(`${result.outcome.padEnd(9)} ${result.path}\n`);
  if (results.some((result) => result.outcome === "kept")) process.stdout.write("A kept file differs from this release's; compare it, then rerun with --force to replace it.\n");
  process.stdout.write(`\nNothing is active yet. To apply:\n${activationSteps(unit, memoryHigh).join("\n")}\n`);
  return 0;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch {
    process.stderr.write("Could not install or verify the Delegatus priority drop-ins.\n");
    process.exitCode = 2;
  }
}
