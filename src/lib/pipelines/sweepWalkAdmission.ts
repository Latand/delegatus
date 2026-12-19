import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { sweepMonotonicNow } from "@/lib/runtime/attemptTempDeadline";
import { SWEEP_YIELD_RSS_BYTES } from "@/lib/maintenance/limits";

type Deferral = "busy" | "memory" | "backoff";

/* The production server bundles this module once per Next layer, and the one
 * sweep worker lives on globalThis: an error thrown by one copy reaches a
 * catch in another. Each class answers `instanceof` from a brand on the
 * value, so every copy classifies the same error the same way. Without it a
 * memory deferral was recorded as a failed pass and backed off for a day. */
type SweepErrorKind = "walk-deferred" | "memory-cap" | "time-cap";
const branded = (value: unknown, kind: SweepErrorKind) =>
  typeof value === "object" && value !== null && (value as { sweepErrorKind?: unknown }).sweepErrorKind === kind;

export class SweepWalkDeferred extends Error {
  readonly sweepErrorKind = "walk-deferred";
  static [Symbol.hasInstance](value: unknown): boolean { return branded(value, "walk-deferred"); }
  /** `walkMs` is how long the helper held the request before deferring it. */
  constructor(readonly reason: Deferral, readonly walkMs?: number) {
    super(`cleanup walk deferred (${reason})`);
  }
}

/** The helper's tree grew past its memory cap and was ended. */
export class SweepMemoryCapExceeded extends Error {
  readonly sweepErrorKind = "memory-cap";
  static [Symbol.hasInstance](value: unknown): boolean { return branded(value, "memory-cap"); }
  constructor(label: string, readonly rssBytes: number, capBytes: number,
    readonly termination: "rss" | "SIGKILL" | "exit-137" = "rss") {
    super(termination !== "rss" ? label + " ended by " + termination + " (memory cause unconfirmed)" : `${label} exceeded its ${Math.round(capBytes / 1024 ** 2)} MiB memory cap`);
  }
}
/** The request ran past its deadline and its helper was ended. */
export class SweepTimeCapExceeded extends Error {
  readonly sweepErrorKind = "time-cap";
  static [Symbol.hasInstance](value: unknown): boolean { return branded(value, "time-cap"); }
}

const PRESSURE_SAMPLE_MS = 250;
let pressureSample: { at: number; value: boolean } | undefined;

export function sweepMemoryPressured(read?: (file: string) => string, now = sweepMonotonicNow()): boolean {
  if (process.platform !== "linux") return false;
  if (!read && pressureSample && now >= pressureSample.at && now - pressureSample.at < PRESSURE_SAMPLE_MS) return pressureSample.value;
  const readFile = read ?? ((file: string) => fs.readFileSync(file, "utf8"));
  let pressured = false;
  try {
    const meminfo = readFile("/proc/meminfo");
    const total = Number(/^MemTotal:\s+(\d+) kB$/m.exec(meminfo)?.[1]);
    const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1]);
    if (available < Math.min(total / 4, 8 * 1024 ** 2)) pressured = true;
  } catch { /* PSI may still be available. */ }
  if (!pressured) try {
    const pressure = readFile("/proc/pressure/memory");
    pressured = Number(/^some avg10=([\d.]+)/m.exec(pressure)?.[1]) >= 10
      || Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1]) >= 5;
  } catch { return false; }
  if (!read) pressureSample = { at: now, value: pressured };
  return pressured;
}

/** Within one admitted job, leave at the next safe checkpoint after pressure
 * starts. An already dispatched mutation keeps its own cleanup deadline. */
export function sweepPressureCheckpoint(checkRss = false, read?: (file: string) => string, now = sweepMonotonicNow,
  rss = () => process.memoryUsage.rss()) {
  let pressured = false, rssAt: number | undefined;
  return (at: number) => {
    if (!pressured) pressured = sweepMemoryPressured(read, now === sweepMonotonicNow ? at : now());
    // A walk asks at every step; reading its own size costs microseconds each
    // time, so it is sampled on the same interval as the machine's pressure.
    if (!pressured && checkRss && (rssAt === undefined || at < rssAt || at - rssAt >= PRESSURE_SAMPLE_MS)) {
      rssAt = at;
      pressured = rss() >= SWEEP_YIELD_RSS_BYTES;
    }
    return pressured;
  };
}

/** Every leased cleaner uses the same state-root lease, including during
 * Viewer succession. Keep observations and queue waits outside the walk. */
export async function withSweepWalk<T>(deadline: number, walk: () => Promise<T>, isPressured = sweepMemoryPressured): Promise<T> {
  if (isPressured()) throw new SweepWalkDeferred("memory");
  const { tryLockFenceExclusive } = await import("../../runtime-host/fenceLock");
  const filename = statePath("cleanup-walk.lock");
  await fs.promises.mkdir(statePath(), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(filename, "a", 0o600);
  const admissibleUntil = Math.min(deadline - 1000, sweepMonotonicNow() + 1000);
  try {
    while (sweepMonotonicNow() < admissibleUntil) {
      const lease = tryLockFenceExclusive({ fd: handle.fd, filename });
      if (lease) {
        try {
          if (isPressured()) throw new SweepWalkDeferred("memory");
          return await walk();
        } finally { lease.release(); }
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(100, admissibleUntil - sweepMonotonicNow()))));
    }
    throw new SweepWalkDeferred("busy");
  } finally { await handle.close(); }
}
