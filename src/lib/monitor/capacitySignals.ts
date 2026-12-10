import { open, opendir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseMeminfo } from "@/lib/proc/memory";
import { parseCpuPressure } from "@/lib/runtime/cpuPressure";
import { AGENT_SLICE, WORK_SLICE } from "@/lib/runtime/cpuPlacement";

const counter = z.number().int().nonnegative();
export const cpuCounters = z.object({
  total: counter, idle: counter, otherUserUsec: counter.nullable(), workUsec: counter.nullable().optional(), cores: counter.positive().nullable(),
});

export interface CapacitySample {
  cpu: z.infer<typeof cpuCounters> | null;
  memory: ReturnType<typeof parseMeminfo>;
  psi: number | null;
  temperatureC: number | null;
}

async function smallText(file: string) {
  try { return await readFile(file, "utf8"); } catch { return ""; }
}

async function aggregateCpu(file: string) {
  // /proc/stat can contain thousands of per-core and interrupt counters.
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = /^cpu\s+([^\n]+)\n/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
    const fields = line?.trim().split(/\s+/).slice(0, 8).map(Number);
    if (fields?.length !== 8 || !fields.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    return { total: fields.reduce((a, b) => a + b), idle: fields[3]! + fields[4]! };
  } finally { await handle.close(); }
}

function coreCount(text: string) {
  if (!/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(text.trim())) return null;
  return text.trim().split(",").reduce((total, range) => {
    const [first, last = first] = range.split("-").map(Number);
    return total + last! - first! + 1;
  }, 0);
}

/** Refuse a partial inventory. A sensor past the budget could be the hottest. */
async function hottestSensor(root: string) {
  let directories = 0, attributes = 0, inputs = 0;
  let hottest: number | null = null;
  try {
    for await (const chip of await opendir(root)) {
      if (++directories > 16) return null;
      if (!/^hwmon\d+$/.test(chip.name)) continue;
      const dir = path.join(root, chip.name);
      for await (const attribute of await opendir(dir)) {
        if (++attributes > 2048) return null;
        if (!/^temp\d+_input$/.test(attribute.name)) continue;
        if (++inputs > 64) return null;
        const raw = (await smallText(path.join(dir, attribute.name))).trim();
        if (!/^-?\d+$/.test(raw)) return null;
        const temp = Number(raw) / 1000;
        hottest = hottest === null ? temp : Math.max(temp, hottest);
      }
    }
  } catch { return null; }
  return hottest;
}

export async function sampleCapacity({ platform = process.platform, proc = "/proc", sys = "/sys",
  uid = process.getuid?.() } = {}): Promise<CapacitySample> {
  const unknown = { cpu: null, memory: null, psi: null, temperatureC: null };
  if (platform !== "linux") return unknown;
  const users = path.join(sys, "fs/cgroup/user.slice");
  const slice = path.join(users, `user-${uid}.slice`, `user@${uid}.service`, "delegatus.slice", AGENT_SLICE, WORK_SLICE);
  const [ticks, mem, pressure, temperatureC, work, allUsers, online] = await Promise.all([
    aggregateCpu(path.join(proc, "stat")).catch(() => null), smallText(path.join(proc, "meminfo")),
    smallText(path.join(proc, "pressure/cpu")), hottestSensor(path.join(sys, "class/hwmon")),
    smallText(path.join(slice, "cpu.stat")), smallText(path.join(users, "cpu.stat")), smallText(path.join(sys, "devices/system/cpu/online")),
  ]);
  const usage = (text: string) => Number(/^usage_usec (\d+)$/m.exec(text)?.[1]);
  const workUsec = usage(work);
  const otherUserUsec = usage(allUsers) - workUsec;
  const psi = parseCpuPressure(pressure);
  // The general memory view defaults missing swap fields to zero. A governor
  // needs positive evidence even when the machine has no configured swap.
  const memory = /^SwapTotal:\s*\d+ kB$/m.test(mem) && /^SwapFree:\s*\d+ kB$/m.test(mem) ? parseMeminfo(mem) : null;
  return {
    cpu: ticks && { ...ticks, workUsec: Number.isSafeInteger(workUsec) ? workUsec : null, otherUserUsec: Number.isSafeInteger(otherUserUsec) && otherUserUsec >= 0 ? otherUserUsec : null, cores: coreCount(online) },
    memory: memory && memory.ramAvailable <= memory.ramTotal ? memory : null,
    psi: psi !== null && psi <= 100 ? psi : null, temperatureC,
  };
}

export function cpuUse(previous: CapacitySample["cpu"], current: CapacitySample["cpu"], elapsedMs: number) {
  if (!previous || !current || elapsedMs <= 0) return null;
  const total = current.total - previous.total, idle = current.idle - previous.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  const cpuPercent = 100 * (1 - idle / total);
  // User-slice CPU outside Delegatus work includes both user and kernel time.
  // A reset or unavailable counter leaves its direction unknown.
  let userPercent: number | null = null;
  if (current.otherUserUsec !== null && previous.otherUserUsec !== null && current.otherUserUsec >= previous.otherUserUsec
    && previous.workUsec != null && current.workUsec != null && current.workUsec >= previous.workUsec
    && current.cores && current.cores === previous.cores) {
    userPercent = Math.min(cpuPercent, 100 * (current.otherUserUsec - previous.otherUserUsec) / (elapsedMs * 1000 * current.cores));
  }
  return { cpuPercent, userPercent };
}
