import os from "node:os";

/**
 * Whole-host CPU load for the resources block: the one-minute load average and
 * the number of cores it is read against. The load average is the kernel's own
 * run-queue figure (/proc/loadavg on Linux, getloadavg on macOS), so reading it
 * is one cheap call and needs no second sample to take a delta against.
 */
export interface SystemLoad {
  loadAverage: number;
  cpuCores: number;
}

/** Windows has no load average: os.loadavg() is a constant [0, 0, 0] there, which
    would read as an idle machine. Report no figure instead. */
export function systemLoad(
  platform: NodeJS.Platform = process.platform,
  loadavg: () => number[] = os.loadavg,
  cores: () => number = defaultCores,
): SystemLoad | null {
  if (platform === "win32") return null;
  const loadAverage = loadavg()[0];
  const cpuCores = cores();
  if (!Number.isFinite(loadAverage) || loadAverage < 0) return null;
  if (!Number.isSafeInteger(cpuCores) || cpuCores < 1) return null;
  return { loadAverage, cpuCores };
}

/* The kernel's run queue counts runnable tasks on every logical CPU of the host,
   so the load average is read against all of them: os.cpus().length.
   os.availableParallelism() follows this process's affinity mask and Bun 1.4
   caps it at 20, so it under-counts a large or cpuset-limited host. The count
   does not change while the process lives, so it is read once. */
let hostCores: number | undefined;

function defaultCores(): number {
  hostCores ??= os.cpus().length;
  return hostCores;
}
