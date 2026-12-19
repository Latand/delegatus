import fs from "node:fs";

import { MEMORY_SAMPLE_INTERVAL_MS } from "./limits";

/** `/proc` reports process times in USER_HZ ticks, 100 on every Linux
 * architecture Node and Bun run on. */
const TICKS_PER_SECOND = 100;
/** A helper's tree is a handful of processes; this bounds a runaway fork. */
const TREE_LIMIT = 512;

export type ProcessTreeUsage = {
  /** Resident bytes of the counted processes. */
  rssBytes: number;
  /** CPU seconds they have used, including the children they have waited for. */
  cpuSeconds: number;
  processes: number;
};

async function readStat(procRoot: string, pid: number) {
  const stat = await fs.promises.readFile(`${procRoot}/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // fields[0] is field 3 (state); utime, stime, cutime, cstime are fields 14-17.
  return (Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])) / TICKS_PER_SECOND;
}

async function readRss(procRoot: string, pid: number) {
  const status = await fs.promises.readFile(`${procRoot}/${pid}/status`, "utf8");
  return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) * 1024;
}

async function childrenOf(procRoot: string, pid: number) {
  const children: number[] = [];
  let threads: string[];
  try { threads = await fs.promises.readdir(`${procRoot}/${pid}/task`); }
  catch { return children; }
  // A child is listed under the thread that forked it.
  for (const thread of threads) {
    try {
      const listed = await fs.promises.readFile(`${procRoot}/${pid}/task/${thread}/children`, "utf8");
      for (const raw of listed.trim().split(/\s+/)) if (Number(raw) > 0) children.push(Number(raw));
    } catch { /* The thread ended between the two reads. */ }
  }
  return children;
}

/** Resident memory and CPU time of a process and its descendants, read
 * without blocking the caller's event loop. `descendantsOnly` leaves out the
 * root, which for a leased helper is the guardian. Null where `/proc` cannot
 * answer: another platform, or the root is gone. */
export async function processTreeUsage(root: number, options: { descendantsOnly?: boolean; procRoot?: string } = {}): Promise<ProcessTreeUsage | null> {
  if (process.platform !== "linux") return null;
  const procRoot = options.procRoot ?? "/proc";
  const pending = [root], seen = new Set<number>();
  let rssBytes = 0, cpuSeconds = 0, processes = 0;
  while (pending.length && seen.size < TREE_LIMIT) {
    const pid = pending.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      if (pid !== root || !options.descendantsOnly) {
        const [rss, cpu] = await Promise.all([readRss(procRoot, pid), readStat(procRoot, pid)]);
        rssBytes += rss; cpuSeconds += cpu; processes++;
      }
    } catch {
      if (pid === root) return null;
      continue;
    }
    pending.push(...await childrenOf(procRoot, pid));
  }
  return { rssBytes, cpuSeconds, processes };
}

export type MemoryWatch = {
  /** The largest sample so far, null when none could be read. */
  peak: () => number | null;
  stop: () => void;
};

/** Samples a helper's tree until stopped and reports the first sample above
 * `capBytes`. One sample runs at a time, off the caller's loop. */
export function watchProcessMemory(pid: number, capBytes: number, onExceed: (rssBytes: number) => void, options: {
  intervalMs?: number;
  sample?: (pid: number) => Promise<number | null>;
} = {}): MemoryWatch {
  const sample = options.sample ?? (async (root: number) => (await processTreeUsage(root, { descendantsOnly: true }))?.rssBytes ?? null);
  let peak: number | null = null, stopped = false, running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sample(pid).then(bytes => {
      if (stopped || bytes === null) return;
      peak = Math.max(peak ?? 0, bytes);
      if (bytes > capBytes) { stopped = true; clearInterval(timer); onExceed(bytes); }
    }, () => {}).finally(() => { running = false; });
  }, options.intervalMs ?? MEMORY_SAMPLE_INTERVAL_MS);
  timer.unref?.();
  return { peak: () => peak, stop: () => { stopped = true; clearInterval(timer); } };
}
